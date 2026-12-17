import { agentMessageSentEvent } from '../events/catalog/agent.message.sent';
import { epicUpdatedEvent } from '../events/catalog/epic.updated';
import { isRecord } from './operator-mcp-secrets';
import type { OperatorWorkspaceDecision } from './operator-workspace-input';
import type { OperatorWorkspaceResources } from './operator-workspace-resources';

const references = {
  epicId: 'epic',
  createdEpicId: 'epic',
  agentId: 'agent',
  targetAgentId: 'agent',
  senderAgentId: 'agent',
  authorAgentId: 'agent',
  createdByAgentId: 'agent',
  parentAgentId: 'agent',
  addedAgentId: 'agent',
  removedAgentId: 'agent',
  teamLeadAgentId: 'agent',
  trackId: 'track',
  reviewId: 'review',
  teamId: 'team',
  statusId: 'status',
  sessionId: 'session',
  sourceSessionId: 'session',
  parentSessionId: 'session',
} as const;

// Historical identifiers describe the published fact. They are not requests to
// load live entities, but a surviving row cannot contradict its recorded owner.
export function eventHistoryProjects(
  resources: OperatorWorkspaceResources,
  decision: OperatorWorkspaceDecision,
) {
  const assignments = decision.workspaceByProject;
  const authorized = (id: unknown): id is string =>
    typeof id === 'string' &&
    assignments.has(id) &&
    resources.projects.get(id) === assignments.get(id);
  const requested = decision.input.query?.ownerProjectId;
  return (name: string, value: unknown): string[] | undefined => {
    if (!isRecord(value)) return;
    const owner = Object.hasOwn(value, 'projectId') ? value.projectId : value.ownerProjectId;
    if (
      !authorized(owner) ||
      (requested !== undefined && owner !== requested) ||
      (Object.hasOwn(value, 'ownerProjectId') && value.ownerProjectId !== owner)
    )
      return;
    const matches = (
      kind: Parameters<OperatorWorkspaceResources['matchesHistory']>[0],
      id: unknown,
      project = owner,
    ) => id === undefined || id === null || resources.matchesHistory(kind, id, project);
    for (const [field, kind] of Object.entries(references)) {
      if (!matches(kind, value[field])) return;
    }
    if (isRecord(value.actor) && value.actor.type === 'agent' && !matches('agent', value.actor.id))
      return;
    if (name.startsWith('epic.') && !matches('epic', value.parentId)) return;
    if (name === epicUpdatedEvent.name && value.changes !== undefined) {
      const changes = epicUpdatedEvent.schema.shape.changes.safeParse(value.changes);
      if (!changes.success) return;
      const { agentId, trackId, parentId, statusId } = changes.data;
      for (const [kind, change] of [
        ['agent', agentId],
        ['track', trackId],
        ['epic', parentId],
        ['status', statusId],
      ] as const) {
        if (change && (!matches(kind, change.previous) || !matches(kind, change.current))) return;
      }
    }
    for (const field of [
      'recipientIds',
      'assignmentRecipientIds',
      'subEpicRecipientIds',
      'targetAgentIds',
    ]) {
      const ids = value[field];
      if (
        ids !== undefined &&
        (!Array.isArray(ids) || !ids.every((id) => resources.matchesHistory('agent', id, owner)))
      )
        return;
    }
    if (name === agentMessageSentEvent.name) {
      const messagePayload = { ...value, projectId: owner };
      Reflect.deleteProperty(messagePayload, 'ownerProjectId');
      const parsed = agentMessageSentEvent.schema.safeParse(messagePayload);
      if (!parsed.success) return;
      const message = parsed.data;
      const target = message.routingKind === 'project' ? message.targetProjectId : owner;
      if (
        !authorized(target) ||
        assignments.get(target) !== assignments.get(owner) ||
        !message.recipients.every((recipient) => matches('agent', recipient.agentId, target))
      )
        return;
      return target === owner ? [owner] : [owner, target];
    }
    if (value.sourceProjectId !== undefined || value.targetProjectId !== undefined) return;
    return [owner];
  };
}
