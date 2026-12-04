import { ValidationError } from '../../../common/errors/error-types';
import { agentNameKey } from '../../storage/models/agent-name-key';
import type {
  SessionFamilyGroup,
  SessionPlanCounts,
  StorageService,
} from '../../storage/interfaces/storage.interface';

export function ensureNoDuplicateAgentNames(templateAgents: Array<{ name: string }>): void {
  const duplicates = findDuplicateAgentNames(templateAgents);
  if (duplicates.length > 0) {
    throw new ValidationError('Template has duplicate agent names', {
      duplicates,
      hint: 'Template agent names (case-insensitive) must be unique for session preservation to work deterministically.',
    });
  }
}

export function findDuplicateAgentNames(templateAgents: Array<{ name: string }>): string[] {
  const seen = new Map<string, string>();
  const duplicates: string[] = [];
  for (const a of templateAgents) {
    const key = agentNameKey(a.name);
    if (seen.has(key)) duplicates.push(a.name);
    else seen.set(key, a.name);
  }
  return duplicates;
}

export async function planAndApplySessionPreservation(
  projectId: string,
  parkedByOldAgentId: Map<string, string[]>,
  oldAgents: Array<{ id: string; name: string; familySlug: string | null }>,
  newAgentNameToId: Record<string, string>,
  storage: Pick<StorageService, 'applySessionPlan'>,
): Promise<SessionPlanCounts> {
  const { toReassign, familyGroups } = planSessionPreservation(
    projectId,
    parkedByOldAgentId,
    oldAgents,
    newAgentNameToId,
  );
  return storage.applySessionPlan(toReassign, [], familyGroups);
}

export function applySessionPreservationInTransaction(
  projectId: string,
  parkedByOldAgentId: Map<string, string[]>,
  oldAgents: Array<{ id: string; name: string; familySlug: string | null }>,
  newAgentNameToId: Record<string, string>,
  storage: Pick<StorageService, 'applySessionPlanInTransaction'>,
): SessionPlanCounts {
  const { toReassign, familyGroups } = planSessionPreservation(
    projectId,
    parkedByOldAgentId,
    oldAgents,
    newAgentNameToId,
  );
  return storage.applySessionPlanInTransaction(toReassign, [], familyGroups);
}

function planSessionPreservation(
  projectId: string,
  parkedByOldAgentId: Map<string, string[]>,
  oldAgents: Array<{ id: string; name: string; familySlug: string | null }>,
  newAgentNameToId: Record<string, string>,
) {
  const oldAgentById = new Map(oldAgents.map((agent) => [agent.id, agent]));

  const toReassign: Array<{ sessionId: string; newAgentId: string }> = [];
  const familyGroups: SessionFamilyGroup[] = [];

  for (const [oldAgentId, sessionIds] of parkedByOldAgentId) {
    const oldAgent = oldAgentById.get(oldAgentId);
    const oldNameKey = oldAgent ? agentNameKey(oldAgent.name) : undefined;
    const newAgentId =
      oldNameKey !== undefined && Object.hasOwn(newAgentNameToId, oldNameKey)
        ? newAgentNameToId[oldNameKey]
        : undefined;
    if (newAgentId) {
      for (const sessionId of sessionIds) toReassign.push({ sessionId, newAgentId });
    } else {
      // A parked row has no agent, and often no epic. The group carries the import project, so
      // write admission checks it for a family move and for a delete (null or blank slug) alike.
      familyGroups.push({ projectId, familySlug: oldAgent?.familySlug ?? null, sessionIds });
    }
  }

  return { toReassign, familyGroups };
}
