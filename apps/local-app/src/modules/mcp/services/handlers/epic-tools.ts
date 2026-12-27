import {
  REMEDIATION_SOURCE_ERROR_CODES,
  type EpicOperationContext,
  type UpdateEpicOperationInput,
  type UpdateEpicOutcome,
} from '../../../epics/services/epics.service';
import type {
  Status,
  Epic,
  EpicRelationCandidate,
  EpicRelationListItem,
} from '../../../storage/models/domain.models';
import { createLogger } from '../../../../common/logging/logger';
import {
  NotFoundError,
  OptimisticLockError,
  RelationConfirmationRequiredError,
  ValidationError,
  ForbiddenError,
  DescriptionEditNotFoundError,
  DescriptionEditAmbiguousError,
  IndexedRelationError,
  RelationRouteConflictError,
} from '../../../../common/errors/error-types';
import {
  McpResponse,
  ListEpicsResponse,
  ListAssignedEpicsTasksResponse,
  CreateEpicResponse,
  GetEpicByIdResponse,
  AddEpicCommentResponse,
  UpdateEpicResponse,
  DeleteEpicResponse,
  SessionContext,
  EpicParentSummary,
  type ListEpicsParams,
  type ListAssignedEpicsTasksParams,
  type CreateEpicParams,
  type GetEpicByIdParams,
  type AddEpicCommentParams,
  type UpdateEpicParams,
  type DeleteEpicParams,
  type EpicRelationsListParams,
  type EpicRelationCandidatesListParams,
  type EpicRelationsSetParams,
  type EpicRelationsDeleteParams,
  type EpicRelationSummary,
  type EpicRelationCandidateSummary,
  type EpicRelationsPageResponse,
  type EpicRelationCandidatesPageResponse,
  type EpicRelationMutationResponse,
  type DeleteEpicRelationResponse,
  type RemediatesSummary,
} from '../../dtos/mcp.dto';
import {
  mapEpicSummary,
  mapEpicListItem,
  mapEpicChild,
  mapEpicParent,
  mapEpicComment,
} from '../mappers/dto-mappers';
import { ServiceUnavailableError } from '../../../../common/errors/service-unavailable.error';
import type { EpicToolContext } from './epic-context';
import { listReviewRequests } from './review-requests';
import {
  mapExternalTaskError,
  readExternalTaskForSession,
  requireAgentForExternalTask,
  summarizeExternalLink,
  summarizeExternalTaskChange,
} from './external-task-resolution';
import type { ExternalTaskLinkInput } from '../../../storage/models/domain.models';
import { findStatusInProject } from '../utils/find-status';
import {
  callerSessionId,
  epicNotFound,
  epicOperationContext,
  loadEpicInSession,
} from '../utils/session-epics';
import {
  resolveSessionContext,
  getActorFromContext,
  getSessionTrackId,
  getSessionTrackScope,
  inSessionTrack,
} from '../utils/session-context-helpers';
import { resolveAgentNames } from '../utils/agent-name-resolver';
import { requireProject } from '../utils/require-project';
import {
  resolveEpicRelationDeletionTarget,
  resolveEpicRelationTarget,
} from '../../../epics/services/epic-relation-target-resolver';

const logger = createLogger('McpService');
const EPIC_DOMAIN_ERROR_CODES = new Set<string>(Object.values(REMEDIATION_SOURCE_ERROR_CODES));
const EPIC_DETAIL_RELATION_LIMIT = 50;

function mapRelation(row: EpicRelationListItem): EpicRelationSummary {
  return {
    relationId: row.relationId,
    relation: row.type,
    sourceEpicId: row.sourceEpicId,
    targetEpicId: row.targetEpicId,
    relatedEpic: {
      id: row.epicId,
      shortId: row.epicId.slice(0, 8),
      title: row.title,
      status: { id: row.statusId, label: row.statusLabel, color: row.statusColor },
      project: { id: row.projectId, name: row.projectName },
    },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapRelationCandidate(row: EpicRelationCandidate): EpicRelationCandidateSummary {
  return {
    id: row.id,
    shortId: row.id.slice(0, 8),
    title: row.title,
    status: { id: row.statusId, label: row.statusLabel, color: row.statusColor },
    project: { id: row.projectId, name: row.projectName },
    parentId: row.parentId,
  };
}

function relationServiceUnavailable(): McpResponse {
  return {
    success: false,
    error: {
      code: 'SERVICE_UNAVAILABLE',
      message:
        'Epic relation writes require full app context (not available in standalone MCP mode)',
    },
  };
}

function relationActorFromSession(
  sessionContext: SessionContext,
): NonNullable<EpicOperationContext['actor']> | null {
  if (sessionContext.type === 'guest') {
    return { type: 'guest', id: sessionContext.guest.id };
  }
  if (sessionContext.agent) {
    return { type: 'agent', id: sessionContext.agent.id };
  }
  return null;
}

function relationAgentContextRequired(): McpResponse {
  return {
    success: false,
    error: { code: 'AGENT_CONTEXT_REQUIRED', message: 'An agent context is required.' },
  };
}

/** The epic tools link only a top-level epic. The refusal comes before any vendor read. */
function externalTaskLinkTopLevelOnly(): McpResponse {
  return {
    success: false,
    error: {
      code: 'EXTERNAL_TASK_LINK_TOP_LEVEL_ONLY',
      message:
        'Only a top-level epic can be linked to an external task. This epic has a parent: link the parent epic instead.',
    },
  };
}

function mapRelationError(error: unknown): McpResponse {
  if (error instanceof ServiceUnavailableError) {
    return relationServiceUnavailable();
  }
  if (error instanceof ForbiddenError) {
    return {
      success: false,
      error: { code: 'AGENT_CONTEXT_REQUIRED', message: error.message },
    };
  }
  if (error instanceof NotFoundError) {
    return {
      success: false,
      error: { code: 'RELATED_EPIC_NOT_FOUND', message: 'Related Epic not found.' },
    };
  }
  if (error instanceof RelationConfirmationRequiredError) {
    // Agent commands never carry accepted facts, so the remedy on this surface
    // is always the explicit one: delete the displaced Related pair, retry.
    return {
      success: false,
      error: {
        code: 'RELATION_CONFIRMATION_REQUIRED',
        message:
          'This change displaces an active relation time route. Delete the existing Related pair explicitly, then retry this command.',
        data: error.details,
      },
    };
  }
  if (error instanceof ValidationError) {
    const code =
      error.details?.code === 'AMBIGUOUS_RELATED_EPIC'
        ? 'AMBIGUOUS_RELATED_EPIC'
        : 'VALIDATION_ERROR';
    return {
      success: false,
      error: { code, message: error.message, data: error.details },
    };
  }
  throw error;
}

async function resolveEpicInSession(
  ctx: EpicToolContext,
  projectId: string,
  epicAddress: string,
  sessionContext: SessionContext,
): Promise<McpResponse> {
  const found = await loadEpicInSession(ctx, projectId, epicAddress, sessionContext);
  return 'epic' in found ? { success: true, data: { epicId: found.epic.id } } : found;
}

/**
 * `remediates` for each remediation root among `epics`. A live source root or a live
 * source task outside the caller's project and track withholds both IDs. A recorded
 * ID that no longer exists hides nothing.
 */
async function remediatesByEpicId(
  ctx: EpicToolContext,
  projectId: string,
  epics: readonly Epic[],
  sessionContext: SessionContext,
): Promise<Map<string, RemediatesSummary>> {
  const remediations = epics.filter(
    (epic): epic is Epic & { remediatesEpicId: string } =>
      !epic.parentId && epic.kind === 'remediation' && !!epic.remediatesEpicId,
  );
  const result = new Map<string, RemediatesSummary>();
  if (remediations.length === 0) return result;
  const sourceIds = new Set<string>();
  for (const epic of remediations) {
    sourceIds.add(epic.remediatesEpicId);
    if (epic.remediatesTaskId) sourceIds.add(epic.remediatesTaskId);
  }
  const [states, scopes] = await Promise.all([
    ctx.storage.getRemediationStates(remediations.map((epic) => epic.id)),
    ctx.storage.getEpicScopes([...sourceIds]),
  ]);
  const hidden = (id: string | null) => {
    const scope = id ? scopes.get(id) : undefined;
    return (
      scope !== undefined &&
      (scope.projectId !== projectId || !inSessionTrack(scope, sessionContext))
    );
  };
  for (const epic of remediations) {
    const state = states.get(epic.id);
    if (!state) continue;
    result.set(
      epic.id,
      hidden(epic.remediatesEpicId) || hidden(epic.remediatesTaskId)
        ? { state: 'outside_scope' }
        : { epicId: epic.remediatesEpicId, taskId: epic.remediatesTaskId, state },
    );
  }
  return result;
}

export async function handleListEpics(ctx: EpicToolContext, params: unknown): Promise<McpResponse> {
  const validated = params as ListEpicsParams;

  const sessionCtxResult = await resolveSessionContext(ctx, validated.sessionId);
  const projectResult = requireProject(sessionCtxResult);
  if (!('project' in projectResult)) return projectResult;
  const { project, sessionContext } = projectResult;
  const trackScope = getSessionTrackScope(sessionContext);

  let statusId: string | undefined;
  if (validated.statusName) {
    const status = await ctx.storage.findStatusByName(project.id, validated.statusName);
    if (!status) {
      return {
        success: false,
        error: {
          code: 'STATUS_NOT_FOUND',
          message: `Status "${validated.statusName}" was not found for project ${project.id}.`,
        },
      };
    }
    statusId = status.id;
  }

  const limit = validated.limit ?? 100;
  const offset = validated.offset ?? 0;
  const query = validated.q?.trim();

  const result = await ctx.storage.listProjectEpics(project.id, {
    trackScope,
    statusId,
    q: query && query.length ? query : undefined,
    limit,
    offset,
    excludeMcpHidden: true,
    parentOnly: true,
  });

  const statusesResult = await ctx.storage.listStatuses(project.id, {
    limit: 1000,
    offset: 0,
  });
  const statusById = new Map<string, Status>();
  for (const s of statusesResult.items) statusById.set(s.id, s);

  const agentIds = new Set<string>();
  for (const epic of result.items) {
    if (epic.agentId) agentIds.add(epic.agentId);
  }

  const agentNameById = await resolveAgentNames(ctx.storage, agentIds);

  const parentIds = result.items.map((epic) => epic.id);
  const subEpicsMap = await ctx.storage.listSubEpicsForParents(project.id, parentIds, {
    trackScope,
    excludeMcpHidden: true,
    type: 'active',
    limitPerParent: 50,
  });

  const remediates = await remediatesByEpicId(ctx, project.id, result.items, sessionContext);
  const epicsWithStatus = result.items.map((epic) => {
    const summary = mapEpicListItem(epic, agentNameById, validated.includeDescription === true);
    const epicRemediates = remediates.get(epic.id);
    if (epicRemediates) summary.remediates = epicRemediates;
    const status = statusById.get(epic.statusId);
    if (status) {
      summary.status = status.label;
    }

    const subEpics = subEpicsMap.get(epic.id) ?? [];
    summary.subEpics = subEpics.map((subEpic) => {
      const child = mapEpicChild(subEpic);
      const subStatus = statusById.get(subEpic.statusId);
      if (subStatus) {
        child.status = subStatus.label;
      }
      return child;
    });

    return summary;
  });

  const response: ListEpicsResponse = {
    epics: epicsWithStatus,
    total: result.total,
    limit: result.limit,
    offset: result.offset,
  };

  return { success: true, data: response };
}

export async function handleListAssignedEpicsTasks(
  ctx: EpicToolContext,
  params: unknown,
): Promise<McpResponse> {
  const validated = params as ListAssignedEpicsTasksParams;

  const sessionCtxResult = await resolveSessionContext(ctx, validated.sessionId);
  const projectResult = requireProject(sessionCtxResult);
  if (!('project' in projectResult)) return projectResult;
  const { project, sessionContext } = projectResult;

  const limit = validated.limit ?? 100;
  const offset = validated.offset ?? 0;

  try {
    const result = await ctx.storage.listAssignedEpics(project.id, {
      agentName: validated.agentName,
      agentScope: getSessionTrackScope(sessionContext),
      limit,
      offset,
      excludeMcpHidden: true,
      excludeDisabledAgent: true,
    });

    const statusesResult = await ctx.storage.listStatuses(project.id, {
      limit: 1000,
      offset: 0,
    });
    const statusById = new Map<string, Status>();
    for (const s of statusesResult.items) statusById.set(s.id, s);

    const agentIds = new Set<string>();
    for (const epic of result.items) {
      if (epic.agentId) agentIds.add(epic.agentId);
    }

    const agentNameById = await resolveAgentNames(ctx.storage, agentIds);

    const lanes = await ctx.storage.listWorktrees(project.id);
    const remediates = await remediatesByEpicId(ctx, project.id, result.items, sessionContext);
    const epicsWithStatus = result.items.map((epic) => {
      const summary: ListAssignedEpicsTasksResponse['epics'][number] = mapEpicSummary(
        epic,
        agentNameById,
      );
      const epicRemediates = remediates.get(epic.id);
      if (epicRemediates) summary.remediates = epicRemediates;
      const lane = lanes.find((row) => row.epicId === epic.id);
      if (lane) summary.worktreePath = lane.path;
      const status = statusById.get(epic.statusId);
      if (status) {
        summary.status = status.label;
      }
      return summary;
    });

    const response: ListAssignedEpicsTasksResponse = {
      epics: epicsWithStatus,
      total: result.total,
      limit: result.limit,
      offset: result.offset,
    };

    return { success: true, data: response };
  } catch (error) {
    if (error instanceof NotFoundError) {
      return {
        success: false,
        error: {
          code: 'AGENT_NOT_FOUND',
          message: `Agent "${validated.agentName}" was not found for project ${project.id}.`,
        },
      };
    }

    if (error instanceof ValidationError) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: error.message,
          data: error.details,
        },
      };
    }

    throw error;
  }
}

export async function handleCreateEpic(
  ctx: EpicToolContext,
  params: unknown,
): Promise<McpResponse> {
  const validated = params as CreateEpicParams;

  const sessionCtxResult = await resolveSessionContext(ctx, validated.sessionId);
  const projectResult = requireProject(sessionCtxResult);
  if (!('project' in projectResult)) return projectResult;
  const { project } = projectResult;

  let statusId: string | undefined;
  if (validated.statusName) {
    const found = await findStatusInProject(ctx.storage, project.id, validated.statusName);
    if (!('status' in found)) return found;
    statusId = found.status.id;
  }

  const sessionCtx = sessionCtxResult.data as SessionContext;
  let title = validated.title;
  let description = validated.description;
  let externalTaskLink: ExternalTaskLinkInput | undefined;
  if (validated.externalTask) {
    if (validated.parentId) return externalTaskLinkTopLevelOnly();
    const read = await readExternalTaskForSession(
      ctx,
      sessionCtx,
      project.id,
      validated.externalTask,
    );
    if ('response' in read) return read.response;
    externalTaskLink = read.resolved.link;
    title ??= read.resolved.detail.title;
    description ??= read.resolved.detail.description ?? undefined;
  }

  try {
    const agentContext = sessionCtx.type === 'agent' ? sessionCtx.agent : null;
    const actor = agentContext
      ? { type: 'agent' as const, id: agentContext.id }
      : sessionCtx.type === 'guest'
        ? { type: 'guest' as const, id: sessionCtx.guest.id }
        : null;

    const sessionId = callerSessionId(sessionCtx);
    const context: EpicOperationContext = {
      actor,
      creatorAgentName: agentContext?.name,
      ...(sessionId && { sessionId }),
    };

    // Refuses a disabled name here; EpicsService keeps the complete read for REST callers.
    // The name still goes along: an auto-clean status clears agentId and the service then
    // assigns by name.
    const assignee = validated.agentName?.trim()
      ? await ctx.storage.getAgentByName(
          project.id,
          validated.agentName,
          getSessionTrackScope(sessionCtx),
          {
            excludeDisabled: true,
          },
        )
      : null;

    const epic = await ctx.epicsService.createEpicForProject(
      project.id,
      {
        // The schema requires a title unless externalTask supplied one above.
        title: title!,
        trackId: getSessionTrackId(sessionCtx),
        description: description ?? null,
        statusId,
        tags: validated.tags ?? [],
        agentId: assignee?.id,
        agentName: validated.agentName,
        parentId: validated.parentId ?? null,
        skillsRequired: validated.skillsRequired ?? null,
        relation: validated.relation,
        relations: validated.relations,
        externalTaskLink,
        kind: validated.kind,
      },
      context,
    );

    const response: CreateEpicResponse = {
      id: epic.id,
      version: epic.version,
    };

    return { success: true, data: response };
  } catch (error) {
    if (error instanceof ServiceUnavailableError) {
      return {
        success: false,
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Epic creation requires full app context (not available in standalone MCP mode)',
        },
      };
    }
    const externalTaskError = mapExternalTaskError(error);
    if (externalTaskError) {
      return externalTaskError;
    }
    // A route conflict inside one create rolled the whole Epic back, so the
    // fix is in the request list; never hint at deleting a stored pair here.
    if (error instanceof RelationRouteConflictError) {
      return {
        success: false,
        error: {
          code: 'RELATION_ROUTE_CONFLICT',
          message: error.message,
          data: error.details,
        },
      };
    }
    if (error instanceof IndexedRelationError) {
      const mapped = mapRelationError(error.cause);
      if (!mapped.success && mapped.error) {
        return {
          ...mapped,
          error: {
            ...mapped.error,
            data: {
              ...(mapped.error.data as Record<string, unknown> | undefined),
              relationIndex: error.relationIndex,
            },
          },
        };
      }
      return mapped;
    }
    if (error instanceof NotFoundError) {
      const carriesRelations =
        validated.relation !== undefined || validated.relations !== undefined;
      if (carriesRelations && error.message.startsWith('Related Epic')) {
        return mapRelationError(error);
      }
      return {
        success: false,
        error: {
          code: 'AGENT_NOT_FOUND',
          message: `Agent "${validated.agentName}" was not found for project ${project.id}.`,
        },
      };
    }

    if (error instanceof ValidationError) {
      if (error.details?.code === 'AMBIGUOUS_RELATED_EPIC') {
        return mapRelationError(error);
      }
      const domainCode = error.details?.code;
      return {
        success: false,
        error: {
          code:
            typeof domainCode === 'string' && EPIC_DOMAIN_ERROR_CODES.has(domainCode)
              ? domainCode
              : 'VALIDATION_ERROR',
          message: error.message,
          data: error.details,
        },
      };
    }
    if (error instanceof ForbiddenError) {
      return mapRelationError(error);
    }

    throw error;
  }
}

export async function handleGetEpicById(
  ctx: EpicToolContext,
  params: unknown,
): Promise<McpResponse> {
  const validated = params as GetEpicByIdParams;

  const sessionCtxResult = await resolveSessionContext(ctx, validated.sessionId);
  const projectResult = requireProject(sessionCtxResult);
  if (!('project' in projectResult)) return projectResult;
  const { project, sessionContext } = projectResult;
  const trackScope = getSessionTrackScope(sessionContext);

  const found = await loadEpicInSession(ctx, project.id, validated.id, sessionContext);
  if (!('epic' in found)) return found;
  const { epic } = found;

  const commentsResult = await ctx.storage.listEpicComments(epic.id, {
    limit: 250,
    offset: 0,
  });
  const subEpicsResult = await ctx.storage.listSubEpics(epic.id, {
    limit: 250,
    offset: 0,
    trackScope,
  });
  const relationsResult = await ctx.storage.listEpicRelations(epic.id, {
    trackScope,
    excludeMcpHidden: true,
    limit: EPIC_DETAIL_RELATION_LIMIT,
    offset: 0,
  });

  let parentEpic: Epic | undefined;
  if (epic.parentId) {
    try {
      const parent = await ctx.storage.getEpic(epic.parentId);
      if (parent.projectId === project.id && inSessionTrack(parent, sessionContext)) {
        parentEpic = parent;
      }
    } catch (error) {
      if (error instanceof NotFoundError) {
        logger.warn({ epicId: epic.id, parentId: epic.parentId }, 'Parent epic missing');
      } else {
        throw error;
      }
    }
  }

  const statusesResult = await ctx.storage.listStatuses(project.id, {
    limit: 1000,
    offset: 0,
  });
  const statusById = new Map<string, Status>();
  for (const s of statusesResult.items) statusById.set(s.id, s);

  const agentIds = new Set<string>();
  if (epic.agentId) agentIds.add(epic.agentId);
  for (const child of subEpicsResult.items) {
    if (child.agentId) agentIds.add(child.agentId);
  }
  if (parentEpic?.agentId) agentIds.add(parentEpic.agentId);

  const agentNameById = await resolveAgentNames(ctx.storage, agentIds);

  let parentSummary: EpicParentSummary | undefined;
  if (parentEpic) {
    const parentStatus = statusById.get(parentEpic.statusId);
    parentSummary = mapEpicParent(
      parentEpic,
      agentNameById,
      parentStatus?.label,
      validated.includeParentDescription === true,
    );
  }

  const epicSummary = mapEpicSummary(epic, agentNameById);
  const epicRemediates = (await remediatesByEpicId(ctx, project.id, [epic], sessionContext)).get(
    epic.id,
  );
  if (epicRemediates) epicSummary.remediates = epicRemediates;
  const epicStatus = statusById.get(epic.statusId);
  if (epicStatus) {
    epicSummary.status = epicStatus.label;
  }

  const subEpicsWithStatus = subEpicsResult.items.map((child) => {
    const childSummary = mapEpicChild(child);
    const childStatus = statusById.get(child.statusId);
    if (childStatus) {
      childSummary.status = childStatus.label;
    }
    return childSummary;
  });

  const response: GetEpicByIdResponse = {
    epic: epicSummary,
    comments: [...commentsResult.items]
      .reverse()
      .map((comment, idx) => ({ ...mapEpicComment(comment), commentNumber: idx + 1 })),
    subEpics: subEpicsWithStatus,
    relations: {
      items: relationsResult.items.map(mapRelation),
      total: relationsResult.total,
      limit: relationsResult.limit,
      offset: relationsResult.offset,
      truncated: relationsResult.total > relationsResult.items.length,
    },
  };

  if (parentSummary) {
    response.parent = parentSummary;
  }

  const lanes = (await ctx.storage.listWorktrees(project.id)).filter(
    (row) => row.epicId === epic.id,
  );
  if (lanes.length > 0) {
    response.worktrees = lanes.map(({ name, path, branch, baseBranch }) => ({
      name,
      path,
      branch,
      baseBranch,
      projectRootPath: project.rootPath,
    }));
    response.worktreeInstruction =
      'This task has a worktree. Work in it by path: `cd <path> && …` for every command. It contains tracked files only; set it up from the project root.';
  }

  const externalLinks = await ctx.storage.listExternalTaskLinksForEpic(epic.id);
  if (externalLinks.length > 0) {
    response.externalLinks = externalLinks.map(summarizeExternalLink);
  }

  if (ctx.gateEvents) {
    const reviewRequests = await listReviewRequests(
      ctx.gateEvents,
      ctx.storage,
      epic,
      sessionContext,
    );
    if (reviewRequests) response.reviewRequests = reviewRequests;
  }

  return { success: true, data: response };
}

export async function handleListEpicRelations(
  ctx: EpicToolContext,
  params: unknown,
): Promise<McpResponse> {
  const validated = params as EpicRelationsListParams;
  const sessionCtxResult = await resolveSessionContext(ctx, validated.sessionId);
  const projectResult = requireProject(sessionCtxResult);
  if (!('project' in projectResult)) return projectResult;

  const focal = await resolveEpicInSession(
    ctx,
    projectResult.project.id,
    validated.epicId,
    projectResult.sessionContext,
  );
  if (!focal.success) return focal;
  const epicId = (focal.data as { epicId: string }).epicId;
  try {
    const result = await ctx.storage.listEpicRelations(epicId, {
      trackScope: getSessionTrackScope(projectResult.sessionContext),
      excludeMcpHidden: true,
      limit: validated.limit,
      offset: validated.offset,
    });
    const response: EpicRelationsPageResponse = {
      items: result.items.map(mapRelation),
      total: result.total,
      limit: result.limit,
      offset: result.offset,
    };
    return { success: true, data: response };
  } catch (error) {
    if (error instanceof NotFoundError) return epicNotFound(epicId);
    throw error;
  }
}

export async function handleListEpicRelationCandidates(
  ctx: EpicToolContext,
  params: unknown,
): Promise<McpResponse> {
  const validated = params as EpicRelationCandidatesListParams;
  const sessionCtxResult = await resolveSessionContext(ctx, validated.sessionId);
  const projectResult = requireProject(sessionCtxResult);
  if (!('project' in projectResult)) return projectResult;

  const focal = await resolveEpicInSession(
    ctx,
    projectResult.project.id,
    validated.epicId,
    projectResult.sessionContext,
  );
  if (!focal.success) return focal;
  const epicId = (focal.data as { epicId: string }).epicId;
  try {
    const result = await ctx.storage.listEpicRelationCandidates(epicId, {
      trackScope: getSessionTrackScope(projectResult.sessionContext),
      q: validated.q,
      excludeMcpHidden: true,
      limit: validated.limit,
      offset: validated.offset,
    });
    const response: EpicRelationCandidatesPageResponse = {
      items: result.items.map(mapRelationCandidate),
      total: result.total,
      limit: result.limit,
      offset: result.offset,
    };
    return { success: true, data: response };
  } catch (error) {
    if (error instanceof NotFoundError) return epicNotFound(epicId);
    throw error;
  }
}

export async function handleSetEpicRelation(
  ctx: EpicToolContext,
  params: unknown,
): Promise<McpResponse> {
  const validated = params as EpicRelationsSetParams;
  const sessionCtxResult = await resolveSessionContext(ctx, validated.sessionId);
  const projectResult = requireProject(sessionCtxResult);
  if (!('project' in projectResult)) return projectResult;
  const sessionCtx = sessionCtxResult.data as SessionContext;

  const focal = await resolveEpicInSession(
    ctx,
    projectResult.project.id,
    validated.epicId,
    projectResult.sessionContext,
  );
  if (!focal.success) return focal;
  const epicId = (focal.data as { epicId: string }).epicId;
  const relationService = ctx.epicRelationsService;
  if (!relationService) return relationServiceUnavailable();
  try {
    const target = await resolveEpicRelationTarget(ctx.storage, epicId, validated.relatedEpicId, {
      excludeMcpHidden: true,
      trackScope: getSessionTrackScope(sessionCtx),
    });
    const actor = relationActorFromSession(sessionCtx);
    if (!actor) return relationAgentContextRequired();
    const relation = await relationService.setRelation(epicId, target.id, validated.relation, {
      actor,
    });
    const response: EpicRelationMutationResponse = {
      epicId,
      relatedEpicId: target.id,
      relation: relation.type,
      sourceEpicId: relation.sourceEpicId,
      targetEpicId: relation.targetEpicId,
    };
    return { success: true, data: response };
  } catch (error) {
    return mapRelationError(error);
  }
}

export async function handleDeleteEpicRelation(
  ctx: EpicToolContext,
  params: unknown,
): Promise<McpResponse> {
  const validated = params as EpicRelationsDeleteParams;
  const sessionCtxResult = await resolveSessionContext(ctx, validated.sessionId);
  const projectResult = requireProject(sessionCtxResult);
  if (!('project' in projectResult)) return projectResult;
  const sessionCtx = sessionCtxResult.data as SessionContext;

  const focal = await resolveEpicInSession(
    ctx,
    projectResult.project.id,
    validated.epicId,
    projectResult.sessionContext,
  );
  if (!focal.success) return focal;
  const epicId = (focal.data as { epicId: string }).epicId;
  const relationService = ctx.epicRelationsService;
  if (!relationService) return relationServiceUnavailable();
  try {
    // Exact full IDs address the pair directly (the delete-only path that
    // keeps a replacement-refusal target deletable after it becomes
    // MCP-hidden); prefixes resolve visible targets only.
    const target = await resolveEpicRelationDeletionTarget(
      ctx.storage,
      epicId,
      validated.relatedEpicId,
      getSessionTrackScope(sessionCtx),
    );
    const actor = relationActorFromSession(sessionCtx);
    if (!actor) return relationAgentContextRequired();
    const deleted = await relationService.deleteRelation(epicId, target.id, { actor });
    const response: DeleteEpicRelationResponse = {
      epicId,
      relatedEpicId: target.id,
      deleted,
    };
    return { success: true, data: response };
  } catch (error) {
    return mapRelationError(error);
  }
}

export async function handleAddEpicComment(
  ctx: EpicToolContext,
  params: unknown,
): Promise<McpResponse> {
  const validated = params as AddEpicCommentParams;

  const sessionCtxResult = await resolveSessionContext(ctx, validated.sessionId);
  if (!sessionCtxResult.success) return sessionCtxResult;
  const sessionCtx = sessionCtxResult.data as SessionContext;

  const authorActor = getActorFromContext(sessionCtx);
  if (!authorActor) {
    return {
      success: false,
      error: {
        code: 'AGENT_REQUIRED',
        message: 'Session must be associated with an agent or guest to add comments',
      },
    };
  }

  const project = sessionCtx.project;
  if (!project) {
    return {
      success: false,
      error: {
        code: 'PROJECT_NOT_FOUND',
        message: 'No project associated with this session',
      },
    };
  }

  const resolved = await resolveEpicInSession(ctx, project.id, validated.epicId, sessionCtx);
  if (!resolved.success) return resolved;
  const epicId = (resolved.data as { epicId: string }).epicId;

  try {
    const comment = await ctx.epicsService.addEpicComment(
      epicId,
      project.id,
      validated.content,
      authorActor.id,
      sessionCtx.type,
    );

    const response: AddEpicCommentResponse = {
      id: comment.id,
    };

    return { success: true, data: response };
  } catch (error) {
    if (error instanceof ServiceUnavailableError) {
      return {
        success: false,
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message:
            'Epic comment creation requires full app context (not available in standalone MCP mode)',
        },
      };
    }
    if (error instanceof NotFoundError) return epicNotFound(epicId);
    if (error instanceof ValidationError) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: error.message,
          data: error.details,
        },
      };
    }
    throw error;
  }
}

export async function handleUpdateEpic(
  ctx: EpicToolContext,
  params: unknown,
): Promise<McpResponse> {
  const validated = params as UpdateEpicParams;

  const sessionCtxResult = await resolveSessionContext(ctx, validated.sessionId);
  if (!sessionCtxResult.success) return sessionCtxResult;
  const sessionCtx = sessionCtxResult.data as SessionContext;
  const { project } = sessionCtx;

  if (!project) {
    return {
      success: false,
      error: {
        code: 'PROJECT_NOT_FOUND',
        message: 'No project associated with this session',
      },
    };
  }

  const found = await loadEpicInSession(ctx, project.id, validated.id, sessionCtx);
  if (!('epic' in found)) return found;
  const { epic } = found;
  const epicId = epic.id;

  const updateData: UpdateEpicOperationInput = {};

  if (validated.title !== undefined) {
    updateData.title = validated.title;
  }

  if (validated.description !== undefined) {
    updateData.description = validated.description;
  }

  if (validated.descriptionEdits !== undefined) {
    updateData.descriptionEdits = validated.descriptionEdits;
  }

  if (validated.appendDescription !== undefined) {
    updateData.appendDescription = validated.appendDescription;
  }

  if (validated.skillsRequired !== undefined) {
    updateData.skillsRequired = validated.skillsRequired;
  }

  if (validated.kind !== undefined) {
    updateData.kind = validated.kind;
  }

  if (validated.statusName) {
    const target = await findStatusInProject(ctx.storage, project.id, validated.statusName);
    if (!('status' in target)) return target;
    updateData.statusId = target.status.id;
  }

  if (validated.assignment) {
    if ('clear' in validated.assignment && validated.assignment.clear) {
      updateData.agentId = null;
    } else if ('agentName' in validated.assignment) {
      try {
        const scope = getSessionTrackScope(sessionCtx);
        const agent = await ctx.storage.getAgentByName(
          project.id,
          validated.assignment.agentName,
          scope,
          {
            excludeDisabled: true,
          },
        );
        updateData.agentId = agent.id;
      } catch (error) {
        if (error instanceof NotFoundError) {
          const agentsList = await ctx.storage.listAgents(
            project.id,
            getSessionTrackScope(sessionCtx),
            {
              limit: 1000,
              offset: 0,
              excludeDisabled: true,
            },
          );
          return {
            success: false,
            error: {
              code: 'AGENT_NOT_FOUND',
              message: `Agent "${validated.assignment.agentName}" was not found for project.`,
              data: {
                availableAgents: agentsList.items.map((a) => ({ id: a.id, name: a.name })),
              },
            },
          };
        }
        throw error;
      }
    }
  }

  if (validated.clearParent) {
    updateData.parentId = null;
  } else if (validated.parentId !== undefined) {
    if (validated.parentId === epicId) {
      return {
        success: false,
        error: {
          code: 'PARENT_INVALID',
          message: 'An epic cannot be its own parent.',
        },
      };
    }

    let parentEpic: Epic;
    try {
      parentEpic = await ctx.storage.getEpic(validated.parentId);
    } catch (error) {
      if (error instanceof NotFoundError) {
        return {
          success: false,
          error: {
            code: 'PARENT_INVALID',
            message: `Parent epic ${validated.parentId} was not found.`,
          },
        };
      }
      throw error;
    }

    if (parentEpic.projectId !== project.id || !inSessionTrack(parentEpic, sessionCtx)) {
      return {
        success: false,
        error: {
          code: 'PARENT_INVALID',
          message: 'Parent epic must belong to the same project and track.',
        },
      };
    }

    updateData.parentId = validated.parentId;
  }

  if (validated.setTags !== undefined) {
    updateData.tags = validated.setTags;
  } else if (validated.addTags || validated.removeTags) {
    const currentTags = new Set<string>(epic.tags);

    if (validated.addTags) {
      validated.addTags.forEach((tag) => currentTags.add(tag));
    }

    if (validated.removeTags) {
      validated.removeTags.forEach((tag) => currentTags.delete(tag));
    }

    updateData.tags = Array.from(currentTags);
  }

  if (validated.externalTask) {
    if ('clear' in validated.externalTask) {
      const agentRequired = requireAgentForExternalTask(sessionCtx);
      if (agentRequired) return agentRequired;
      updateData.externalTask = { clear: true };
    } else {
      // A clear stays possible on a sub-epic, so a link that exists can be removed.
      const parentAfterUpdate =
        updateData.parentId !== undefined ? updateData.parentId : epic.parentId;
      if (parentAfterUpdate) return externalTaskLinkTopLevelOnly();
      // The vendor read runs before, and outside, the versioned update.
      const read = await readExternalTaskForSession(
        ctx,
        sessionCtx,
        project.id,
        validated.externalTask,
      );
      if ('response' in read) return read.response;
      updateData.externalTask = { set: read.resolved.link };
    }
  }

  let updatedEpic: Epic;
  let outcome: UpdateEpicOutcome | undefined;
  try {
    const context = epicOperationContext(sessionCtx);

    const result = await ctx.epicsService.updateEpicWithOutcome(
      epicId,
      updateData,
      validated.version,
      context,
    );
    updatedEpic = result.epic;
    outcome = result.outcome;
  } catch (error) {
    if (error instanceof ServiceUnavailableError) {
      return {
        success: false,
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Epic updates require full app context (not available in standalone MCP mode)',
        },
      };
    }
    const externalTaskError = mapExternalTaskError(error);
    if (externalTaskError) {
      return externalTaskError;
    }
    if (error instanceof NotFoundError) return epicNotFound(epicId);
    if (error instanceof OptimisticLockError) {
      const currentEpic = await ctx.storage.getEpic(epicId);
      if (!inSessionTrack(currentEpic, sessionCtx)) return epicNotFound(epicId);
      return {
        success: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `Epic version conflict. Expected version ${validated.version}, but current version is ${currentEpic.version}.`,
          data: {
            currentVersion: currentEpic.version,
          },
        },
      };
    }
    if (error instanceof DescriptionEditNotFoundError) {
      return {
        success: false,
        error: { code: 'DESCRIPTION_EDIT_NOT_FOUND', message: error.message, data: error.details },
      };
    }
    if (error instanceof DescriptionEditAmbiguousError) {
      return {
        success: false,
        error: { code: 'DESCRIPTION_EDIT_AMBIGUOUS', message: error.message, data: error.details },
      };
    }
    if (error instanceof ValidationError) {
      return {
        success: false,
        error: {
          code: 'HIERARCHY_CONFLICT',
          message: error.message,
        },
      };
    }
    throw error;
  }

  const response: UpdateEpicResponse = {
    id: updatedEpic.id,
    version: updatedEpic.version,
  };

  if (outcome?.descriptionEdit) {
    const descriptionEdit = outcome.descriptionEdit;
    if (descriptionEdit.descriptionEdits) {
      response.descriptionEdits = descriptionEdit.descriptionEdits;
    }
    if (descriptionEdit.appended) {
      response.appended = descriptionEdit.appended;
    }
    response.descriptionLength = descriptionEdit.descriptionLength;
  }

  if (outcome?.externalTask) {
    response.externalTask = summarizeExternalTaskChange(outcome.externalTask);
  }

  if (
    sessionCtx.type === 'agent' &&
    sessionCtx.agent?.id &&
    outcome.statusChanged &&
    validated.assignment === undefined &&
    outcome.agentUnchanged &&
    outcome.previousAssigneeAgent?.id === sessionCtx.agent.id
  ) {
    response.hint = `CHECK REQUIRED: Epic moved to a new status while still assigned to ${outcome.previousAssigneeAgent.name}. Answer this before continuing — is this a handoff to another agent? If YES, call devchain_update_epic with assignment: { agentName: "Target Agent" } now. If NO, the current assignee remains and you may proceed. Do not skip this check.`;
  }

  return { success: true, data: response };
}

export async function handleDeleteEpic(
  ctx: EpicToolContext,
  params: unknown,
): Promise<McpResponse> {
  const validated = params as DeleteEpicParams;

  const sessionCtxResult = await resolveSessionContext(ctx, validated.sessionId);
  if (!sessionCtxResult.success) return sessionCtxResult;
  const sessionCtx = sessionCtxResult.data as SessionContext;
  const { project } = sessionCtx;

  if (!project) {
    return {
      success: false,
      error: {
        code: 'PROJECT_NOT_FOUND',
        message: 'No project associated with this session',
      },
    };
  }

  const found = await loadEpicInSession(ctx, project.id, validated.id, sessionCtx);
  if (!('epic' in found)) return found;
  const { epic } = found;
  const epicId = epic.id;

  try {
    const context = epicOperationContext(sessionCtx);
    await ctx.epicsService.deleteEpic(epicId, context);
  } catch (error) {
    if (error instanceof ServiceUnavailableError) {
      return {
        success: false,
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Epic deletion requires full app context (not available in standalone MCP mode)',
        },
      };
    }
    if (error instanceof NotFoundError) return epicNotFound(epicId);
    throw error;
  }

  const response: DeleteEpicResponse = {
    id: epic.id,
    deleted: true,
  };

  return { success: true, data: response };
}
