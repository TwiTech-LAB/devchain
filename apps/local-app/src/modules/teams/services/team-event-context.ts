import type { AgentStorage, ProjectStorage } from '../../storage/interfaces/storage.interface';

/** The display names that enrich a team membership event, when they can be read. */
interface TeamEventNames {
  projectName?: string;
  teamLeadAgentName?: string;
}

export async function resolveTeamEventNames(
  storage: Pick<AgentStorage, 'getAgent'> & Pick<ProjectStorage, 'getProject'>,
  projectId: string,
  teamLeadAgentId: string | null,
): Promise<TeamEventNames> {
  const names: TeamEventNames = {};
  try {
    names.projectName = (await storage.getProject(projectId)).name;
  } catch {
    // Enrichment may be unavailable by the time the event is published.
  }
  if (teamLeadAgentId) {
    try {
      names.teamLeadAgentName = (await storage.getAgent(teamLeadAgentId)).name;
    } catch {
      // The team lead may have been deleted after the membership changed.
    }
  }
  return names;
}

export function buildLeadRecipientIds(teamLeadAgentId: string | null): string[] {
  return teamLeadAgentId ? [teamLeadAgentId] : [];
}
