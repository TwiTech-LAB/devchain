import { HOW_IT_WORKS_TAG, ROUTED_BINDING_STATES } from '@devchain/shared';
import { Inject, Injectable } from '@nestjs/common';
import { getEnvConfig } from '../../../common/config/env.config';
import { isClaimedHost } from '../../remotes/host-api-key';
import { isTurnBusy } from '../../sessions/services/agent-presence-aggregator';
import { AgentReportStore, type AgentReportPage } from '../../sessions/services/agent-report.store';
import {
  TerminalActivityService,
  type BackgroundWork,
} from '../../terminal/services/terminal-activity.service';
import { SessionsService } from '../../sessions/services/sessions.service';
import {
  ProviderUsageService,
  type ProjectProviderLimits,
} from '../../provider-usage/services/provider-usage.service';
import { QuestionsService, type WaitingPrompt } from '../../questions/questions.service';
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
  background?: BackgroundWork;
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

/** The oldest prompts that progress names. The counts cover all of them. */
const MAX_WAITING_ITEMS = 10;

type WaitingItem = Omit<WaitingPrompt, 'projectId' | 'createdAt'> & { ageMs: number };

export interface ProjectProgress {
  agentReports: AgentReportPage;
  asOf: string;
  project: ProjectIdentity;
  statuses: Array<ProjectStatusSummary & Pick<ProjectStatusProgress, 'topLevel' | 'subEpics'>>;
  recentEpics: { items: RecentProjectEpic[]; total: number };
  agents: MainAgent<ProgressAgent>[];
  tracks: ProjectTrack<ProgressAgent>[];
  waitingOnUser: {
    questions: number;
    uncertain?: number;
    oldestQuestionAgeMs: number | null;
    vaultRequests: number;
    /** Only while something waits. */
    items?: WaitingItem[];
  };
  /** Only while an account of an enabled agent is near its usage limit or used up. */
  providerLimits?: ProjectProviderLimits;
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

function toWaitingItem(
  { projectId: _projectId, createdAt, ...prompt }: WaitingPrompt,
  now: number,
): WaitingItem {
  return { ...prompt, ageMs: Math.max(0, now - createdAt) };
}

@Injectable()
export class ProjectProgressService {
  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: ProjectProgressStorage,
    private readonly sessions: SessionsService,
    private readonly reports: AgentReportStore,
    private readonly teams: TeamsService,
    private readonly settings: SettingsService,
    private readonly questions: QuestionsService,
    private readonly vaultRequests: VaultRequestStore,
    private readonly providerUsage: ProviderUsageService,
    private readonly activity: TerminalActivityService,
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
    const [statusRows, recentEpics, currentEpics, tracks, { roster, presence }, providerLimits] =
      await Promise.all([
        this.storage.listProjectStatusProgress([id]),
        this.storage.listRecentProjectEpics(id, limit),
        this.storage.listAgentCurrentEpics(id),
        this.storage.listTracks(id),
        this.readPresence([id]),
        this.providerUsage.getProjectLimits(id),
      ]);
    const tasksByAgent = new Map(currentEpics.map(({ agentId, ...task }) => [agentId, task]));
    // Read after the last await, so no prompt opens or ends between this read and the answer.
    const waiting = this.questions.waiting(new Set([id]));
    const waitingAgents = new Set(waiting.map(({ agentId }) => agentId));
    const now = Date.now();
    const grouped = groupRoster(tracks, roster, ({ id, name, disabled }): ProgressAgent => {
      const state = presence.get(id);
      const background = state?.sessionId && this.activity.getBackground(state.sessionId);
      return {
        ...(background && { background }),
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
        waitingQuestion: waitingAgents.has(id),
        currentTask: tasksByAgent.get(id) ?? null,
        recentSteps: state?.recentSteps ?? [],
      };
    });

    const uncertain = waiting.filter((item) => item.uncertain).length;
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
        questions: waiting.length,
        ...(uncertain && { uncertain }),
        oldestQuestionAgeMs: waiting.length ? Math.max(0, now - waiting[0].createdAt) : null,
        vaultRequests: this.readVaultCounts().get(id) ?? 0,
        ...(waiting.length > 0 && {
          items: waiting.slice(0, MAX_WAITING_ITEMS).map((prompt) => toWaitingItem(prompt, now)),
        }),
      },
      ...(providerLimits && { providerLimits }),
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
    }
    for (const { projectId } of this.questions.waiting(new Set(projectIds)))
      counts.get(projectId)!.waitingQuestions++;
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
