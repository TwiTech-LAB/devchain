import { isRecord } from './operator-mcp-secrets';
import { eventHistoryProjects } from './operator-event-history';
import type { OperatorWorkspaceDecision } from './operator-workspace-input';
import { denyWorkspace, type OperatorWorkspaceResources } from './operator-workspace-resources';

const rowOwners = {
  'sessions.create-save-point': 'session',
  'sessions.list': 'session',
  'sessions.get': 'session',
  'sessions.launch': 'session',
  'sessions.restore': 'session',
  'sessions.rollback': 'session',
  'sessions.fork': 'session',
  'sessions.get-agent-tree': 'session',
  'sessions.list-agent-history': 'session',
  'epics.create': 'epic',
  'epics.get': 'epic',
  'epics.list': 'epic',
  'epics.list-children': 'epic',
  'epics.list-relation-candidates': 'epic',
  'epics.update': 'epic',
  'epics.update-batch': 'epic',
  'agents.get': 'agent',
  'profiles.get': 'profile',
  'provider-configs.get': 'providerConfig',
  'teams.get': 'team',
  'reviews.get': 'review',
  'comments.list': 'comment',
  'records.get': 'record',
  'prompts.get': 'prompt',
  'statuses.get': 'status',
  'scheduled-epics.get': 'schedule',
} as const;

const entityKeys = {
  agentId: 'agent',
  senderAgentId: 'agent',
  targetAgentId: 'agent',
  targetAgentIds: 'agent',
  sessionId: 'session',
  sourceSessionId: 'session',
  parentSessionId: 'session',
  epicId: 'epic',
  epicIds: 'epic',
  relatedEpicId: 'epic',
  sourceEpicId: 'epic',
  targetEpicId: 'epic',
  reviewId: 'review',
  teamId: 'team',
  trackId: 'track',
} as const;

// Check the materialized rows as well as the original query filter. Session DTOs, presence
// maps and relation targets need an owner lookup even when there is no projectId field.
export function operatorResultProjects(
  resources: OperatorWorkspaceResources,
  decision: OperatorWorkspaceDecision,
  data: unknown,
): string[] {
  const operation = decision.operation.id;
  const returned = new Set<string>();
  const epicRows = new WeakSet<object>();
  const project = (id: unknown) => {
    const current = resources.requireProject(id);
    if (decision.filter && !decision.workspaceByProject.has(current)) denyWorkspace();
    returned.add(current);
  };
  const workspace = (id: unknown) => {
    const current = resources.requireWorkspace(id);
    if (decision.filter && !decision.filter.workspaceIds.includes(current)) denyWorkspace();
  };
  // History rows can name deleted epics, agents and tracks, so they have no owner to look up.
  // The service reads only the requested project's rows.
  if (decision.operation.domain === 'analytics' || operation === 'projects.get-changes') {
    if (decision.projectIds.length !== 1) denyWorkspace();
    project(decision.projectIds[0]);
    return [...returned].sort();
  }
  if (operation === 'events.list' && isRecord(data) && Array.isArray(data.items)) {
    const projects = eventHistoryProjects(resources, decision);
    for (const event of data.items) {
      if (!isRecord(event) || typeof event.name !== 'string') denyWorkspace();
      const owners = projects(event.name, event.payload);
      if (!owners) denyWorkspace();
      owners.forEach(project);
    }
    return [...returned].sort();
  }
  const row = (item: unknown) => {
    const projectRow = [
      'projects.list',
      'projects.list-progress',
      'projects.get',
      'projects.get-by-path',
      'projects.update',
    ].includes(operation);
    if (!projectRow && operation !== 'workspaces.list' && !Object.hasOwn(rowOwners, operation))
      return;
    if (!isRecord(item)) denyWorkspace();
    if (operation === 'workspaces.list') workspace(item.id);
    if (projectRow) project(item.id);
    if (Object.hasOwn(rowOwners, operation)) {
      const kind = rowOwners[operation as keyof typeof rowOwners];
      project(resources.ownerOf(kind, item.id));
      if (kind === 'epic' && operation !== 'epics.list-relation-candidates') epicRows.add(item);
    }
  };

  if (Array.isArray(data)) data.forEach(row);
  else if (isRecord(data)) {
    if (operation === 'sessions.list-messages' || operation === 'sessions.get-message') {
      const entries = operation === 'sessions.list-messages' ? data.messages : [data.message];
      if (!Array.isArray(entries)) denyWorkspace();
      for (const entry of entries) {
        if (!isRecord(entry)) denyWorkspace();
        project(resources.requireMessageProject(entry));
      }
    }
    if (Array.isArray(data.items)) data.items.forEach(row);
    else if (data.id !== undefined) row(data);
    if (operation === 'sessions.get-agent-presence') {
      for (const id of Object.keys(data)) project(resources.ownerOf('agent', id));
    }
    if (operation === 'cloud.list-egress-overrides')
      for (const id of Object.keys(data)) project(id);
  }

  const visit = (value: unknown, key: string): void => {
    if (Array.isArray(value)) {
      for (const child of value) visit(child, key);
      return;
    }
    if (value === undefined || value === null) return;
    if (/^(?:project|ownerProject|sourceProject|targetProject|connectedProject)Ids?$/.test(key))
      project(value);
    if (/^(?:workspace|replacementWorkspace)Ids?$/.test(key)) workspace(value);
    if (
      Object.hasOwn(entityKeys, key) &&
      !(decision.operation.domain === 'integrations' && key === 'sessionId')
    ) {
      project(resources.ownerOf(entityKeys[key as keyof typeof entityKeys], value));
    }
    if (!isRecord(value)) return;
    if (value.id !== undefined) {
      if (key === 'project' || key === 'projects') project(value.id);
      if (key === 'workspace' || key === 'workspaces') workspace(value.id);
      if (key === 'relatedEpic' || key === 'epic') {
        const owner = resources.ownerOf('epic', value.id);
        project(owner);
        if (value.projectId === owner) epicRows.add(value);
      }
      if (key === 'agent') project(resources.ownerOf('agent', value.id));
    }
    for (const [field, child] of Object.entries(value)) {
      // Epic.data is an arbitrary user record. Secret scrubbing still traverses it.
      if (field === 'data' && epicRows.has(value)) continue;
      visit(child, field);
    }
  };
  visit(data, '');
  return [...returned].sort();
}
