import {
  OPERATOR_CALL_TOOL_NAMES,
  OPERATOR_CONTROL_SCOPE,
  OperatorScopedContextSchema,
} from '@devchain/shared';
import { SettingsService } from '../settings/services/settings.service';
import { Injectable } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  SCOPED_OPERATOR_PATH,
  trustedOperatorRoute,
} from '../remotes/services/operator-proxy-context';
import { REMOTE_PROXY_PATH_PREFIX } from '../remotes/services/remote-proxy.service';
import { currentOperatorAuthority, type ScopedOperatorCaller } from './operator-scoped-caller';
import { denyWorkspace, OperatorWorkspaceReader } from './operator-workspace-resources';
import {
  operationReadArgs,
  type OperationTool,
  type OperationCallArgs,
} from './operator-mcp.tools';
import type { OperationCatalogEntry } from './operation-catalog';

const id = z.string().min(1);
export const scopedProxyRequest = z
  .object({
    v: z.literal(1),
    id: z.string().uuid(),
    context: OperatorScopedContextSchema,
    owner: z
      .object({
        kind: z.literal('vm'),
        remoteId: id,
        peerId: id,
        projects: z.array(z.object({ projectId: id, workspaceId: id }).strict()),
      })
      .strict(),
    method: id,
    path: id,
    tool: z.enum(OPERATOR_CALL_TOOL_NAMES),
    args: operationReadArgs,
    waitPermit: z.literal(true).optional(),
  })
  .strict();

const responseSchema = z
  .object({
    v: z.literal(1),
    id: z.string().uuid(),
    result: z
      .object({
        content: z
          .array(z.object({ type: z.literal('text'), text: z.string() }).strict())
          .length(1),
      })
      .strict(),
    projectAccess: z
      .object({ targetProjectIds: z.array(id), returnedProjectIds: z.array(id) })
      .strict(),
  })
  .strict();

@Injectable()
export class OperatorScopedProxy {
  constructor(
    private readonly adapter: HttpAdapterHost,
    private readonly reader: OperatorWorkspaceReader,
    private readonly settings: SettingsService,
  ) {}

  async forward(
    remoteId: string,
    caller: ScopedOperatorCaller,
    operation: OperationCatalogEntry,
    tool: OperationTool,
    args: OperationCallArgs,
    markDispatched?: (sent: boolean) => void,
    waitPermit = false,
  ) {
    const authority = currentOperatorAuthority(caller);
    const owner = this.reader.remoteOwner(authority, remoteId);
    const routingId = args.target?.projectId;
    if (routingId !== undefined && !owner.projects.some((row) => row.projectId === routingId))
      denyWorkspace();
    const id = randomUUID();
    const { routineAnswers, ...context } = authority.context;
    const projectId = args.params?.projectId;
    // The proxy awaits the VM key. Only build the outgoing body after that wait.
    const verify = (supportsRoutineAnswers: boolean) => {
      const live = currentOperatorAuthority(caller);
      const current = this.reader.remoteOwner(live, remoteId);
      if (!isDeepStrictEqual(owner, current)) denyWorkspace();
      const allow =
        supportsRoutineAnswers &&
        routineAnswers &&
        live.context.routineAnswers &&
        context.permission === OPERATOR_CONTROL_SCOPE &&
        ['questions.list', 'questions.get', 'questions.apply-action'].includes(operation.id) &&
        projectId &&
        owner.projects.some((row) => row.projectId === projectId) &&
        this.settings.isOperatorRoutineAnswersEnabled(projectId);
      markDispatched?.(true);
      return {
        v: 1,
        id,
        context: allow ? { ...context, routineAnswers: true } : context,
        owner,
        method: operation.method,
        path: operation.path,
        tool,
        args,
        ...(waitPermit && { waitPermit }),
      };
    };
    const fastify = this.adapter.httpAdapter.getInstance<FastifyInstance>();
    const response = await trustedOperatorRoute.run(
      { remoteId, peerId: owner.peerId, verify },
      async () =>
        await fastify.inject({
          method: 'POST',
          url: REMOTE_PROXY_PATH_PREFIX + encodeURIComponent(remoteId) + SCOPED_OPERATOR_PATH,
          payload: {},
        }),
    );
    if (response.statusCode >= 400 && response.statusCode < 500) markDispatched?.(false);
    if (response.statusCode !== 200) denyWorkspace();
    const reply = responseSchema.parse(response.json());
    if (reply.id !== id) denyWorkspace();
    // An unrelated roster change cannot invalidate a completed write.
    const current = this.reader.remoteOwner(currentOperatorAuthority(caller), remoteId);
    if (current.peerId !== owner.peerId) denyWorkspace();
    const assigned = new Map(owner.projects.map((row) => [row.projectId, row.workspaceId]));
    const live = new Map(current.projects.map((row) => [row.projectId, row.workspaceId]));
    const { targetProjectIds, returnedProjectIds } = reply.projectAccess;
    if (routingId !== undefined && !targetProjectIds.includes(routingId)) denyWorkspace();
    for (const projectId of [...targetProjectIds, ...returnedProjectIds]) {
      if (!assigned.has(projectId) || assigned.get(projectId) !== live.get(projectId))
        denyWorkspace();
    }
    caller.reportAccess?.(reply.projectAccess);
    return reply.result;
  }
}
