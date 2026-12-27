import { Injectable } from '@nestjs/common';
import { OPERATOR_CONTROL_SCOPE, OperatorScopedContextSchema } from '@devchain/shared';
import { isDeepStrictEqual } from 'node:util';
import type { ApiEffect } from '../../common/http/api-contract';
import { QuestionsService } from '../questions/questions.service';
import { SessionsMessagePoolService } from '../sessions/services/sessions-message-pool.service';
import { ProjectTemplateUpgradeService } from '../projects/services/project-template-upgrade.service';
import { ExternalTimeMutationService } from '../external-integrations/my-work/external-time-mutation.service';
import { ExternalEditSessionStore } from '../external-integrations/sessions/external-edit-session.store';
import type { OperationCatalogEntry } from './operation-catalog';
import { isRecord } from './operator-mcp-secrets';
import { OperationError } from './operator-mcp.error';
import { operationReadArgs, type OperationCallArgs } from './operator-mcp.tools';
import { operatorWorkspaceRule } from './operator-workspace-rules';
import { operatorResultProjects } from './operator-workspace-results';
import { eventHistoryProjects } from './operator-event-history';
import { resolveOperatorInput, type OperatorWorkspaceDecision } from './operator-workspace-input';
import {
  appOperator,
  denyWorkspace,
  OperatorWorkspaceReader,
  type OperatorWorkspaceResources,
  type OperatorWorkspaceAuthority,
  requireSameOperatorCaller,
  resourceId,
} from './operator-workspace-resources';

export type { OperatorWorkspaceAuthority } from './operator-workspace-resources';

export type {
  OperatorWorkspaceDecision,
  OperatorWorkspaceFilter,
} from './operator-workspace-input';

const readableVariants = new Set(['projects.import', 'provider-usage.get', 'preflight.check']);

function validatedEffect(operation: OperationCatalogEntry, input: OperationCallArgs): ApiEffect {
  const hasOffset = Object.hasOwn(input, 'resultOffset');
  if (
    input.operation !== operation.id ||
    !operationReadArgs.safeParse(input).success ||
    Object.hasOwn(input, 'resultId') ||
    (hasOffset && input.resultOffset !== 0)
  )
    denyWorkspace();
  const params = input.params ?? {};
  if (
    Object.keys(params).length !== operation.pathParams.length ||
    !operation.pathParams.every(
      (key) => Object.hasOwn(params, key) && params[key] !== '.' && params[key] !== '..',
    )
  )
    denyWorkspace();
  for (const field of ['query', 'body', 'headers'] as const) {
    const schema = operation[field];
    const value = input[field] ?? {};
    if (schema ? !schema.validate(value).valid : !isRecord(value) || Object.keys(value).length)
      denyWorkspace();
  }
  const effect =
    typeof operation.effect === 'function' ? operation.effect(input) : operation.effect;
  if (hasOffset && effect !== 'read') denyWorkspace();
  return effect;
}

function checkRoutingProject(
  decision: OperatorWorkspaceDecision,
  resources: OperatorWorkspaceResources,
): void {
  const route = decision.routingProject;
  if (!route) return;
  if (resources.projects.get(route.projectId) !== route.workspaceId) denyWorkspace();
  resources.requireLocal(route.projectId);
}

@Injectable()
export class OperatorWorkspacePolicy {
  constructor(
    private readonly reader: OperatorWorkspaceReader,
    private readonly questions: QuestionsService,
    private readonly messages: SessionsMessagePoolService,
    private readonly backups: ProjectTemplateUpgradeService,
    private readonly edits: ExternalEditSessionStore,
    private readonly time: ExternalTimeMutationService,
  ) {}

  canDiscover(operation: OperationCatalogEntry, authority: OperatorWorkspaceAuthority): boolean {
    return this.discoveryFilter(authority)(operation);
  }

  // Validate once within a synchronous catalog scan. Never retain this across requests.
  discoveryFilter({ context, owner }: OperatorWorkspaceAuthority) {
    let validContext: boolean | undefined;
    return (operation: OperationCatalogEntry): boolean => {
      const rule = operatorWorkspaceRule(operation.id);
      if (!rule || rule === 'local' || operation.localOnly) return false;
      validContext ??= OperatorScopedContextSchema.safeParse(context).success;
      if (!validContext) return false;
      if (owner.kind === 'vm' && operation.routing === 'home' && !operation.homeOfflineVm)
        return false;
      const selected = context.policy.effective.kind === 'selected';
      const full = context.permission === OPERATOR_CONTROL_SCOPE;
      if (selected && (rule === 'installation' || (rule === 'preflight' && !full))) return false;
      return (
        full ||
        operation.effect === 'read' ||
        (typeof operation.effect === 'function' && readableVariants.has(operation.id))
      );
    };
  }

  async authorize(
    operation: OperationCatalogEntry,
    input: OperationCallArgs,
    authority: OperatorWorkspaceAuthority,
  ): Promise<OperatorWorkspaceDecision> {
    try {
      const rule = operatorWorkspaceRule(operation.id);
      if (!rule || !this.canDiscover(operation, authority)) denyWorkspace();
      const effect = validatedEffect(operation, input);
      if (effect !== 'read' && authority.context.permission !== OPERATOR_CONTROL_SCOPE)
        denyWorkspace();
      const { owner } = authority;
      if (owner.kind !== 'home' && owner.kind !== 'vm') denyWorkspace();
      if (
        input.target?.remoteId !== undefined &&
        (owner.kind !== 'vm' || input.target.remoteId !== owner.remoteId)
      )
        denyWorkspace();

      const liveOwners: string[] = [];
      const { params = {} } = input;
      const body = isRecord(input.body) ? input.body : {};
      if (rule === 'question') {
        // Do not load question details before verifying access. Refresh after the async lookup.
        const initial = this.reader.snapshot(authority);
        initial.requireLocal(initial.requireProject(params.projectId));
        const question = await this.questions.get(
          params.projectId,
          params.requestId,
          appOperator(authority),
        );
        if (
          operation.id === 'questions.apply-action' &&
          (body.action !== 'answer' ||
            !question.actions.includes('answer') ||
            body.sessionId !== question.sessionId ||
            body.runId !== question.runId ||
            body.revision !== question.revision)
        )
          denyWorkspace();
        liveOwners.push(question.projectId);
      }
      const resources = this.reader.snapshot(authority);
      if (rule === 'message') {
        const message = this.messages.getMessageById(params.id);
        if (!message) denyWorkspace();
        liveOwners.push(resources.requireMessageProject(message));
      }
      if (
        operation.id === 'projects.get-template-backup' ||
        operation.id === 'projects.restore-backup'
      ) {
        const backup = this.backups.getBackupInfo(resourceId(params.backupId ?? body.backupId));
        liveOwners.push(resourceId(backup?.projectId));
      }
      if (operation.domain === 'integrations') {
        if (params.sessionId) {
          const session = this.edits.get(params.sessionId);
          if (!session.ok) denyWorkspace();
          liveOwners.push(
            session.value.projectId,
            resources.ownerOf('connection', session.value.connectionId),
          );
        }
        if (params.operationId) {
          const receipt = this.time.inspectOperation(params.operationId);
          liveOwners.push(resources.ownerOf('connection', receipt?.tuple.connectionId));
        }
      }
      const { collection, routingProject, localProjectIds, ...scope } = resolveOperatorInput(
        resources,
        operation,
        rule,
        input,
        liveOwners,
      );
      return {
        ...scope,
        routingProject,
        localProjectIds,
        workspaceByProject: new Map(
          scope.projectIds.map((id) => [id, resources.projects.get(id)!]),
        ),
        operation,
        effect,
        rule,
        authority: structuredClone(authority),
        input: structuredClone(input),
        filter: collection ? scope : null,
      };
    } catch {
      return denyWorkspace();
    }
  }

  eventFilter(decision: OperatorWorkspaceDecision, current: OperatorWorkspaceAuthority) {
    requireSameOperatorCaller(decision.authority, current);
    if (decision.operation.id !== 'events.list' || !decision.filter) denyWorkspace();
    const projects = eventHistoryProjects(this.reader.snapshot(current), decision);
    return (name: string, payload: unknown) => projects(name, payload) !== undefined;
  }

  messageFilter(decision: OperatorWorkspaceDecision, current: OperatorWorkspaceAuthority) {
    requireSameOperatorCaller(decision.authority, current);
    if (decision.operation.id !== 'sessions.list-messages' || !decision.filter) denyWorkspace();
    const resources = this.reader.snapshot(current);
    return (message: { projectId: string; agentId: string; senderAgentId?: string }) => {
      if (!decision.workspaceByProject.has(message.projectId)) return false;
      try {
        resources.requireMessageProject(message);
        return true;
      } catch (error) {
        if (error instanceof OperationError && error.code === 'OPERATOR_ACCESS_DENIED')
          return false;
        throw error;
      }
    };
  }

  async recheck(
    previous: OperatorWorkspaceDecision,
    current: OperatorWorkspaceAuthority,
  ): Promise<OperatorWorkspaceDecision> {
    const { authority, operation, input } = previous;
    requireSameOperatorCaller(authority, current);
    const next = await this.authorize(operation, input, current);
    if (
      next.effect !== previous.effect ||
      next.rule !== previous.rule ||
      !isDeepStrictEqual(next.routingProject, previous.routingProject) ||
      !isDeepStrictEqual(next.localProjectIds, previous.localProjectIds) ||
      !isDeepStrictEqual(next.workspaceByProject, previous.workspaceByProject) ||
      !isDeepStrictEqual(next.workspaceIds, previous.workspaceIds)
    )
      denyWorkspace();
    return next;
  }

  // The storage gate calls this synchronously immediately before each project write.
  assertWrite(
    decision: OperatorWorkspaceDecision,
    projectId: string | undefined,
    current: OperatorWorkspaceAuthority,
  ): void {
    requireSameOperatorCaller(decision.authority, current);
    const resources = this.reader.snapshot(current);
    checkRoutingProject(decision, resources);
    if (decision.rule === 'newProject') {
      if (isRecord(decision.input.body) && decision.input.body.workspaceId !== undefined)
        resources.requireWorkspace(decision.input.body.workspaceId);
      return;
    }
    if (projectId !== undefined) {
      resources.requireProject(projectId);
      if (decision.rule === 'workspace') {
        if (!decision.workspaceIds.includes(resources.projects.get(projectId)!)) denyWorkspace();
      } else if (decision.rule !== 'installation' && !decision.projectIds.includes(projectId))
        denyWorkspace();
    } else if (decision.effect !== 'read') {
      const actual = resolveOperatorInput(
        resources,
        decision.operation,
        decision.rule,
        decision.input,
        [],
      );
      if (
        !isDeepStrictEqual(actual.projectIds, decision.projectIds) ||
        !isDeepStrictEqual(actual.workspaceIds, decision.workspaceIds)
      )
        denyWorkspace();
    }
    for (const [id, workspaceId] of decision.workspaceByProject) {
      if (resources.projects.get(id) !== workspaceId) denyWorkspace();
    }
    for (const id of decision.localProjectIds) resources.requireLocal(id);
  }

  assertResult(
    decision: OperatorWorkspaceDecision,
    data: unknown,
    current: OperatorWorkspaceAuthority,
  ): string[] {
    try {
      requireSameOperatorCaller(decision.authority, current);
      const resources = this.reader.snapshot(current);
      checkRoutingProject(decision, resources);
      // A successful move or deletion may itself have changed the target's membership.
      const id = decision.operation.id;
      for (const [projectId, workspaceId] of decision.workspaceByProject) {
        const actual = resources.projects.get(projectId);
        if (
          current.owner.kind === 'home' &&
          id === 'projects.delete' &&
          !resources.projectExists(projectId)
        )
          continue;
        if (
          actual !== workspaceId &&
          !(
            id === 'projects.update' &&
            actual &&
            isRecord(decision.input.body) &&
            decision.input.body.workspaceId === actual
          )
        )
          denyWorkspace();
      }
      for (const projectId of decision.localProjectIds) resources.requireLocal(projectId);
      return operatorResultProjects(resources, decision, data);
    } catch {
      return denyWorkspace();
    }
  }
}
