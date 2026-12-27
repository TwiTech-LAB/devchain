import type { ApiEffect } from '../../common/http/api-contract';
import type { OperationCatalogEntry } from './operation-catalog';
import { isRecord } from './operator-mcp-secrets';
import type { OperationCallArgs } from './operator-mcp.tools';
import {
  denyWorkspace,
  type OperatorProjectOwner,
  type OperatorWorkspaceAuthority,
  type OperatorWorkspaceResources,
} from './operator-workspace-resources';
import type { OperatorWorkspaceRule } from './operator-workspace-rules';

export interface OperatorWorkspaceFilter {
  readonly projectIds: readonly string[];
  readonly workspaceIds: readonly string[];
}

export interface OperatorWorkspaceDecision extends OperatorWorkspaceFilter {
  readonly operation: OperationCatalogEntry;
  readonly input: OperationCallArgs;
  readonly authority: OperatorWorkspaceAuthority;
  readonly effect: ApiEffect;
  readonly rule: OperatorWorkspaceRule;
  readonly routingProject?: OperatorProjectOwner;
  readonly localProjectIds: readonly string[];
  readonly workspaceByProject: ReadonlyMap<string, string>;
  /** Apply before counting and paging. An empty list selects no rows. */
  readonly filter: OperatorWorkspaceFilter | null;
}

type Entity = Parameters<OperatorWorkspaceResources['ownerOf']>[0];

const references = {
  agentId: 'agent',
  expectedAgentId: 'agent',
  targetAgentId: 'agent',
  targetAgentIds: 'agent',
  createdByAgentId: 'agent',
  authorAgentId: 'agent',
  teamLeadAgentId: 'agent',
  memberAgentIds: 'agent',
  templateAgentId: 'agent',
  profileId: 'profile',
  profileIds: 'profile',
  providerConfigId: 'providerConfig',
  switchToProviderConfigId: 'providerConfig',
  configIds: 'providerConfig',
  promptIds: 'prompt',
  statusId: 'status',
  statusIds: 'status',
  templateStatusId: 'status',
  trackId: 'track',
  targetTrackId: 'track',
  epicId: 'epic',
  targetEpicId: 'epic',
  templateParentEpicId: 'epic',
  parentIds: 'epic',
  epicIds: 'epic',
  expectedDeletedScheduleIds: 'schedule',
  sourceSessionId: 'session',
  replaceRunningSessionId: 'session',
  savePointId: 'session',
  sessionId: 'session',
  teamId: 'team',
  commentId: 'reviewComment',
  linkId: 'link',
} as const satisfies Record<string, Entity>;

function each(value: unknown, visit: (item: unknown) => void) {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    for (const item of value) visit(item);
  } else visit(value);
}

// Resolve only contract references. Template-local IDs, arbitrary epic data and provider IDs
// are not references into the current project's tables.
export function resolveOperatorInput(
  resources: OperatorWorkspaceResources,
  operation: OperationCatalogEntry,
  rule: OperatorWorkspaceRule,
  input: OperationCallArgs,
  liveOwners: readonly string[],
) {
  const { params = {}, query = {} } = input;
  const body = isRecord(input.body) ? input.body : {};
  const projects = new Set<string>();
  const workspaces = new Set<string>();
  const project = (id: unknown) => {
    const current = resources.requireProject(id);
    projects.add(current);
    workspaces.add(resources.projects.get(current)!);
  };
  const entity = (kind: Entity, id: unknown) => project(resources.ownerOf(kind, id));
  const workspace = (id: unknown) => workspaces.add(resources.requireWorkspace(id));
  const checkReferences = (record: Record<string, unknown>) => {
    for (const [field, kind] of Object.entries(references)) {
      // External edit sessions are scoped to a provider connection, not an agent.
      if (operation.domain === 'integrations' && (field === 'sessionId' || field === 'commentId'))
        continue;
      // A phase history can be read after its root epic was deleted; the service scopes it.
      if (operation.domain === 'analytics' && field === 'epicId') continue;
      each(record[field], (id) => entity(kind, id));
    }
    each(record.parentId, (id) =>
      entity(operation.domain === 'reviews' ? 'reviewComment' : 'epic', id),
    );
    // A reader of a removed track still gets its last changes. The service scopes them.
    if (
      operation.id !== 'projects.get-changes' &&
      record.track !== undefined &&
      record.track !== 'main' &&
      record.track !== 'all'
    )
      entity('track', record.track);
  };

  if (rule === 'local') denyWorkspace();
  if (rule === 'installation' && !resources.entire) denyWorkspace();

  for (const owner of liveOwners) project(owner);
  if (rule !== 'installation') {
    each(params.projectId, project);
    each(query.projectId, project);
    each(query.ownerProjectId, project);
    each(query.workspaceId, workspace);
    if (rule !== 'newProject') each(body.projectId, project);
    each(body.projectIds, project);
    each(body.workspaceId, workspace);
    checkReferences(params);
    checkReferences(query);
    checkReferences(body);
  }
  switch (rule) {
    case 'installation':
      each(body.projectId, project);
      each(body.connectedProjectIds, project);
      if (operation.id === 'settings.update') {
        each(body.initialSessionPromptId, (id) => entity('prompt', id));
        if (isRecord(body.initialSessionPromptIds)) {
          for (const [projectId, promptId] of Object.entries(body.initialSessionPromptIds)) {
            project(projectId);
            if (promptId !== null && resources.ownerOf('prompt', promptId) !== projectId)
              denyWorkspace();
          }
        }
      }
      each(body.projectIds, project);
      break;
    case 'collection':
    case 'project':
    case 'question':
    case 'message':
    case 'epicList':
      break;
    case 'optionalProject':
      if (!query.projectId && !resources.entire) denyWorkspace();
      break;
    case 'newProject':
      if (body.projectId !== undefined && resources.projectExists(body.projectId)) denyWorkspace();
      if (!body.workspaceId && !resources.entire) denyWorkspace();
      break;
    case 'workspace':
      workspace(params.id);
      each(body.replacementWorkspaceId, workspace);
      break;
    case 'projectId':
      project(params.id);
      break;
    case 'projectPath':
      project(resources.projectAtPath(query.path));
      break;
    case 'preflight':
      if (query.projectPath !== undefined) project(resources.projectAtPath(query.projectPath));
      if (!resources.entire && (!projects.size || ['true', '1'].includes(String(query.all))))
        denyWorkspace();
      break;
    case 'relation': {
      entity('epic', params.relatedEpicId);
      const confirmation = isRecord(body.confirmation) && body.confirmation.acceptedRouteEffect;
      if (isRecord(confirmation)) {
        entity('epic', confirmation.sourceEpicId);
        entity('epic', confirmation.targetEpicId);
      }
      break;
    }
    case 'epicBatch':
      each(body.updates, (update) => {
        if (!isRecord(update)) denyWorkspace();
        entity('epic', update.id);
        checkReferences(update);
      });
      break;
    case 'remoteOperation': {
      const owner = resources.remoteOperation(params.operationId);
      if (owner !== null) project(owner);
      each(body.connectedProjectIds, project);
      break;
    }
    case 'agent':
    case 'epic':
    case 'team':
    case 'session':
      if (params.id !== undefined) entity(rule, params.id);
      break;
    default:
      entity(rule, params.id);
  }

  if (operation.domain === 'projects' && isRecord(body.statusMappings)) {
    for (const statusId of Object.keys(body.statusMappings)) entity('status', statusId);
  }
  if (operation.id === 'remotes.disconnect-all') {
    each(body.projects, (item) => {
      if (!isRecord(item)) denyWorkspace();
      project(item.projectId);
    });
  }
  if (
    operation.id === 'integrations.retry-subtask' ||
    operation.id === 'integrations.verify-subtask'
  )
    project(resources.managedSubtask(params.id));
  if (operation.domain === 'teams') {
    each(body.profileConfigSelections, (item) => {
      if (!isRecord(item)) denyWorkspace();
      checkReferences(item);
    });
  }
  if (operation.domain === 'watchers' && (body.scope || body.scopeFilterId)) {
    const existing = params.id ? resources.watcher(params.id) : undefined;
    const scope = body.scope ?? existing?.scope;
    const filter = body.scopeFilterId === undefined ? existing?.scopeFilterId : body.scopeFilterId;
    if (scope === 'agent' || scope === 'profile') entity(scope, filter);
  }

  if (
    !projects.size &&
    ![
      'installation',
      'collection',
      'workspace',
      'newProject',
      'optionalProject',
      'preflight',
      'remoteOperation',
    ].includes(rule)
  )
    denyWorkspace();
  const multiProject =
    rule === 'relation' ||
    rule === 'installation' ||
    rule === 'remoteOperation' ||
    [
      'epics.list-external-sources-batch',
      'epics.summarize-relations',
      'epics.summarize-time',
      'remotes.disconnect-all',
      'remotes.estimate-host-install',
    ].includes(operation.id);
  if (!multiProject && projects.size > 1) denyWorkspace();
  if (rule === 'relation' && workspaces.size !== 1) denyWorkspace();
  // A routing hint can constrain an established owner, never establish it.
  let routingProject: OperatorWorkspaceDecision['routingProject'];
  if (input.target?.projectId !== undefined) {
    const target = resources.requireProject(input.target.projectId);
    if (projects.size && !projects.has(target)) denyWorkspace();
    resources.requireLocal(target);
    routingProject = { projectId: target, workspaceId: resources.projects.get(target)! };
  }
  const localProjectIds =
    operation.routing === 'project' || rule === 'preflight' ? [...projects].sort() : [];
  for (const id of localProjectIds) resources.requireLocal(id);

  // Relation candidates span the focal workspace, including other authorized projects.
  const relationQuery = [
    'epics.list-relation-candidates',
    'epics.list-relations',
    'epics.summarize-relations',
  ].includes(operation.id);
  const collection = rule === 'collection' || relationQuery;
  if (collection) {
    if (!workspaces.size) for (const id of resources.workspaces) workspaces.add(id);
    // A project-routed message has a source and destination in the same workspace.
    // Events filter by the source, delivery logs by the recipient.
    if (
      !projects.size ||
      relationQuery ||
      operation.id === 'events.list' ||
      operation.id === 'sessions.list-messages'
    ) {
      for (const [id, workspaceId] of resources.projects)
        if (workspaces.has(workspaceId)) projects.add(id);
    }
  }
  return {
    projectIds: [...projects].sort(),
    workspaceIds: [...workspaces].sort(),
    routingProject,
    localProjectIds,
    collection,
  };
}
