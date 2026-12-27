import { OPERATOR_READ_SCOPE, readOperatorResultOwner } from '@devchain/shared';
import {
  runOperatorExecution,
  type OperatorRequestCaller,
} from '../../common/http/operator-request';
import {
  OperatorWorkspacePolicy,
  type OperatorWorkspaceDecision,
} from './operator-workspace-policy';
import {
  appOperator,
  denyWorkspace,
  type OperatorHeldAccess,
} from './operator-workspace-resources';
import { OperatorScopedProxy } from './operator-scoped-proxy';
import {
  currentOperatorAuthority,
  operatorBriefing,
  type ScopedOperatorCaller,
} from './operator-scoped-caller';
export type { ScopedOperatorCaller } from './operator-scoped-caller';
import { Injectable } from '@nestjs/common';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import type { ApiEffect } from '../../common/http/api-contract';
import { createLogger } from '../../common/logging/logger';
import { OperationCatalog, type OperationCatalogEntry } from './operation-catalog';
import { OperatorHttpDispatcher } from './operator-http-dispatcher';
import { OperatorMcpAccessService } from './operator-mcp-access.service';
import {
  encodeOperatorResult,
  formatCatalogResult,
  formatOperationPart,
  formatOperatorResult,
  OPERATOR_RESULT_PART_BYTES,
  serializeOperatorResult,
} from './operator-mcp-results';
import { assertSafeOperatorInput, isRecord } from './operator-mcp-secrets';
import { ACCESS_CHANGE_WAITS, OperationError } from './operator-mcp.error';
import { OperatorResultStore, type OperatorCallerKind } from './operator-result.store';
import {
  operatorFallbackTargetRequired,
  operatorTargetRule,
  OperatorTargetResolver,
  type OperatorDestination,
  type OperatorFallbackTarget,
} from './operator-target-resolver';
import { OperatorWaitPermits, type OperatorWait } from './operator-wait-permits';
import {
  isOperationTool,
  operationCallArgs,
  operationContinuationArgs,
  operationDescribeArgs,
  operationEffects,
  operationFindArgs,
  operationReadArgs,
  type OperationCallArgs,
  type OperationTool,
} from './operator-mcp.tools';

const logger = createLogger('OperatorMcpService');
const CODE_DOMAIN = 'code';

/** `codeReadingEnabled` is home's value as pushed to this VM. */
type OperatorFallbackCaller = OperatorFallbackTarget & {
  confirmDestructive: boolean;
  codeReadingEnabled: boolean;
};

/**
 * The mark of a call that came to Home over the bridge. Only the tunnel sets it, and nothing in
 * a request can. It is a function, because the bridge can accept the change during the call.
 */
type HeldFromCaller = () => OperatorHeldAccess;

/** `isAdmitted` checks the own access of the link or helper again, for a call that already runs. */
type BridgeMark = { held: HeldFromCaller; isAdmitted: () => boolean; fallback?: never };

export type OperatorCaller =
  | ScopedOperatorCaller
  // A token without `held` came to the endpoint for an own HTTPS proxy.
  | {
      kind: Exclude<OperatorCallerKind, 'helper'>;
      held?: never;
      isAdmitted?: never;
      fallback?: never;
    }
  | ({ kind: 'token' } & BridgeMark)
  | ({ kind: 'helper'; kid: string } & BridgeMark)
  // A VM answers for an offline Home. The bridge compared the version of all its settings.
  | {
      kind: 'helper';
      kid: string;
      held?: never;
      fallback: OperatorFallbackCaller & { peerListOnly?: never };
    }
  | {
      kind: 'token';
      held?: never;
      fallback: OperatorFallbackCaller & { peerListOnly?: true };
    };

@Injectable()
export class OperatorMcpService {
  constructor(
    private readonly catalog: OperationCatalog,
    private readonly dispatcher: OperatorHttpDispatcher,
    private readonly targetResolver: OperatorTargetResolver,
    private readonly resultStore: OperatorResultStore,
    private readonly policy: OperatorWorkspacePolicy,
    private readonly proxy: OperatorScopedProxy,
    private readonly access: OperatorMcpAccessService,
    private readonly waits: OperatorWaitPermits,
  ) {}

  async callTool(name: string, args: unknown, caller: OperatorCaller): Promise<CallToolResult> {
    const scoped = caller.kind === 'oauth' ? caller : undefined;
    const proxied = scoped?.authority.owner.kind === 'vm' && !caller.fallback;
    const resultCaller =
      caller.kind === 'helper'
        ? ({ callerKind: 'helper', helperKid: caller.kid } as const)
        : caller.kind === 'oauth'
          ? undefined
          : { callerKind: caller.kind };
    let operationId: string | undefined;
    let effect: ApiEffect | undefined;
    let target: OperatorDestination['kind'] | undefined;
    let status = 200;
    let writeDispatched = false;
    let wait: OperatorWait | undefined;
    const markDispatched = (sent: boolean) => {
      writeDispatched = sent && effect !== undefined && effect !== 'read';
    };
    try {
      if (scoped) {
        const { context } = currentOperatorAuthority(scoped);
        if (
          context.permission === OPERATOR_READ_SCOPE &&
          isOperationTool(name) &&
          operationEffects[name] !== 'read'
        )
          denyWorkspace();
      }
      if (caller.fallback?.peerListOnly) {
        throw operatorFallbackTargetRequired(caller.fallback.peers);
      }
      if (name === 'devchain_operations_find') {
        effect = 'read';
        assertSafeOperatorInput(args);
        return formatCatalogResult(this.find(parseArgs(operationFindArgs, args), caller));
      }
      if (name === 'devchain_operations_describe') {
        effect = 'read';
        assertSafeOperatorInput(args);
        const { ids } = parseArgs(operationDescribeArgs, args);
        return formatCatalogResult({ operations: ids.map((id) => this.describe(id, caller)) });
      }
      if (!isOperationTool(name)) {
        throw new OperationError(404, 'UNKNOWN_TOOL', 'Unknown operator tool.');
      }

      const raw = asRecord(args);
      if (typeof raw?.operation !== 'string' || !raw.operation) {
        throw new OperationError(400, 'VALIDATION_ERROR', 'Supply an operation ID.');
      }
      if (name === 'devchain_operations_read' && Object.hasOwn(raw, 'resultId')) {
        effect = 'read';
        assertSafeOperatorInput(raw);
        const { operation: id, resultId, resultOffset } = parseArgs(operationContinuationArgs, raw);
        if (scoped) {
          const operation = this.requireOperation(id, caller);
          operationId = id;
          const remoteId = readOperatorResultOwner(resultId);
          if (remoteId && scoped.authority.owner.kind === 'home') {
            return await this.proxy.forward(remoteId, scoped, operation, name, {
              operation: id,
              resultId,
              resultOffset,
            });
          }
          return await this.resultStore.readScoped(
            resultId,
            id,
            resultOffset,
            proxied,
            async (previous, access) => {
              const verified = await this.policy.recheck(
                previous,
                currentOperatorAuthority(scoped),
              );
              this.policy.assertResult(
                verified,
                { projectIds: access.returnedProjectIds },
                currentOperatorAuthority(scoped),
              );
              scoped.reportAccess?.(access);
            },
          );
        }
        if (!resultCaller) denyWorkspace();
        return this.resultStore.read(
          {
            resultId,
            operationId: id,
            ...resultCaller,
            fallbackRemoteId: caller.fallback?.remoteId,
            offset: resultOffset,
          },
          () => {
            const operation = this.requireOperation(id, caller);
            operationId = operation.id;
            this.authorize(caller, operation);
            assertStillAdmitted(caller);
          },
        );
      }
      const operation = this.requireOperation(raw.operation, caller);
      operationId = operation.id;
      let input = this.validateInput(name, operation, raw);
      effect = typeof operation.effect === 'function' ? operation.effect(input) : operation.effect;
      if (
        scoped &&
        effect !== 'read' &&
        scoped.authority.context.permission === OPERATOR_READ_SCOPE
      )
        denyWorkspace();
      if (effect !== operationEffects[name]) {
        const expectedTool = (Object.keys(operationEffects) as OperationTool[]).find(
          (tool) => operationEffects[tool] === effect,
        );
        throw new OperationError(400, 'EFFECT_MISMATCH', `Call ${expectedTool} for this input.`, {
          expectedTool,
        });
      }
      this.authorize(caller, operation);
      wait = this.waits.admit(operation.id, input, caller, proxied);
      input = wait.input;
      const waits = wait.granted;
      const admission = waits ? this.access.admissionState(caller) : undefined;

      const identity = this.requestCaller(caller, operation.id);
      const destination = proxied
        ? { kind: 'home' as const }
        : await this.targetResolver.resolve(operation, input, caller.fallback);
      target = destination.kind;
      await this.assertVmsAccepted(operation, destination, input, caller);
      if (scoped && destination.kind === 'remote') {
        return await this.proxy.forward(
          destination.remoteId,
          scoped,
          operation,
          name,
          input,
          markDispatched,
          waits,
        );
      }
      const decision = scoped
        ? await this.policy.authorize(operation, input, currentOperatorAuthority(scoped))
        : undefined;
      const dispatch = () =>
        this.dispatcher.dispatch(operation, input, destination, waits, identity);
      const response =
        scoped && decision
          ? await this.dispatchScoped(decision, scoped, dispatch, markDispatched)
          : await dispatch();
      // The owner check awaits, so it runs first: no await may follow the admission check.
      if (waits && !proxied && response.status >= 200 && response.status < 300) {
        const owner = await this.targetResolver.resolve(operation, input, caller.fallback);
        if (!isDeepStrictEqual(owner, destination)) {
          throw new OperationError(
            409,
            'PROJECT_OWNER_CHANGED',
            'The project changed its owner during the wait. Read again with the same cursor.',
          );
        }
      }
      if (waits && this.access.admissionState(caller) !== admission) denyWorkspace();
      if (effect === 'read') assertStillAdmitted(caller);
      // Code reading can end during the call. An app has this check in its tunnel.
      if (caller.held && operation.domain === CODE_DOMAIN)
        this.requireOperation(operation.id, caller);
      status = response.status;
      if (status >= 400 && status < 500) markDispatched(false);
      const secretPaths = operation.secrets?.response;
      if (status < 200 || status >= 300) {
        if (scoped) denyWorkspace();
        return formatOperatorResult(response.data, {
          secretPaths,
          error: { status, includeBody: target === 'remote' || Boolean(secretPaths?.length) },
        });
      }

      const { data } = response;
      if (data === undefined) {
        throw new OperationError(
          502,
          'INVALID_REST_RESPONSE',
          'The operation did not return JSON.',
        );
      }
      const projectAccess =
        scoped && decision
          ? {
              targetProjectIds: decision.routingProject
                ? [...new Set([...decision.projectIds, decision.routingProject.projectId])]
                : [...decision.projectIds],
              returnedProjectIds: this.policy.assertResult(
                decision,
                data,
                currentOperatorAuthority(scoped),
              ),
            }
          : undefined;
      if (projectAccess) scoped?.reportAccess?.(projectAccess);
      const text = serializeOperatorResult(data, { secretPaths });
      if (Buffer.byteLength(text) <= OPERATOR_RESULT_PART_BYTES) {
        return { content: [{ type: 'text', text }] };
      }
      if (effect === 'read') {
        if (scoped && decision && projectAccess) {
          const owner = scoped.authority.owner;
          return this.resultStore.save(
            {
              callerKind: 'oauth',
              operationId: operation.id,
              fallbackRemoteId: owner.kind === 'vm' ? owner.remoteId : undefined,
              decision,
              projectAccess,
              proxied,
            },
            text,
          );
        }
        if (!resultCaller) denyWorkspace();
        return this.resultStore.save(
          {
            operationId: operation.id,
            ...resultCaller,
            fallbackRemoteId: caller.fallback?.remoteId,
          },
          text,
        );
      }
      return formatOperationPart(encodeOperatorResult(text), 0);
    } catch (error) {
      // A transport failure or failed release cannot tell us whether the owner committed.
      if (writeDispatched) scoped?.reportUnknownOutcome?.();
      const failure =
        scoped &&
        (!(error instanceof OperationError) ||
          !['UNKNOWN_OPERATION', 'EFFECT_MISMATCH', 'TARGET_REQUIRED'].includes(error.code))
          ? new OperationError(
              403,
              'OPERATOR_ACCESS_DENIED',
              'Operation unavailable for this connection.',
            )
          : error instanceof OperationError
            ? error
            : new OperationError(
                500,
                'OPERATION_FAILED',
                'The operator call could not be completed.',
              );
      status = failure.status;
      return formatOperatorResult(
        { code: failure.code, message: failure.message, details: failure.details },
        { error: { status } },
      );
    } finally {
      wait?.release();
      logger.info({ operationId, effect, target, status }, 'Operator MCP call');
    }
  }

  private requestCaller(caller: OperatorCaller, operation: string): OperatorRequestCaller {
    if (caller.kind === 'oauth')
      return appOperator(caller.authority, () => currentOperatorAuthority(caller));
    const admission =
      operation === 'questions.apply-action' ? this.access.admissionState(caller) : undefined;
    const isAdmitted = () =>
      (!caller.held || caller.isAdmitted()) &&
      (admission === undefined || this.access.admissionState(caller) === admission);
    if (caller.kind === 'helper') return { kind: 'helper', connectionId: caller.kid, isAdmitted };
    return { kind: caller.kind === 'token' && caller.held ? 'link' : caller.kind, isAdmitted };
  }

  private async dispatchScoped<T>(
    decision: OperatorWorkspaceDecision,
    caller: ScopedOperatorCaller,
    dispatch: () => Promise<T>,
    markDispatched: (sent: boolean) => void,
  ) {
    const { operation, filter, workspaceByProject } = decision;
    return runOperatorExecution(
      {
        operationId: operation.id,
        filter,
        workspaceByProject,
        eventFilter: () => this.policy.eventFilter(decision, currentOperatorAuthority(caller)),
        messageFilter: () => this.policy.messageFilter(decision, currentOperatorAuthority(caller)),
        beforeDispatch: async () => {
          await this.policy.recheck(decision, currentOperatorAuthority(caller));
          markDispatched(true);
        },
        assertWrite: (projectId) => {
          try {
            this.policy.assertWrite(decision, projectId, currentOperatorAuthority(caller));
          } catch (error) {
            markDispatched(false);
            throw error;
          }
        },
      },
      dispatch,
    );
  }

  private visibleOperations(caller: OperatorCaller) {
    const codeReading = this.allowsCodeReading(caller);
    const operations = this.catalog
      .list()
      .filter((operation) => codeReading || operation.domain !== CODE_DOMAIN);
    return caller.kind === 'oauth'
      ? operations.filter(this.policy.discoveryFilter(caller.authority))
      : operations;
  }

  /**
   * The one gate of the `code` operations. A call that home answers uses the home setting.
   * A fallback call on a VM uses the value home pushed. A claimed VM answers other calls
   * only when home already admitted them (the proxied branch) or for a caller on the same
   * machine, so it does not check them again.
   */
  private allowsCodeReading(caller: OperatorCaller): boolean {
    if (caller.fallback) return caller.fallback.codeReadingEnabled;
    if (this.waitsForCodeReading(caller)) return false;
    return this.access.isClaimed() || this.access.isCodeReadingEnabled();
  }

  /** Home turned code reading on, and DevChain Cloud has not accepted it yet. */
  private waitsForCodeReading(caller: OperatorCaller): boolean {
    return heldAccess(caller)?.code ?? false;
  }

  /**
   * No call over the bridge may reach a VM that DevChain Cloud has not accepted. A Home
   * operation can contact a VM too, if its input names the VM, an operation on it or its project.
   */
  private async assertVmsAccepted(
    operation: OperationCatalogEntry,
    destination: OperatorDestination,
    input: OperationCallArgs,
    caller: OperatorCaller,
  ): Promise<void> {
    const waiting = heldAccess(caller)?.remoteIds;
    if (!waiting?.size) return;
    const reached =
      destination.kind === 'remote'
        ? waiting.has(destination.remoteId)
        : await this.targetResolver.namesVm(operation, input, waiting);
    if (reached) throw accessChangeWaits();
  }

  private find(
    { query, domain, effect, limit = 50, offset = 0 }: z.infer<typeof operationFindArgs>,
    caller: OperatorCaller,
  ) {
    const operations = this.visibleOperations(caller);
    if (!query && !domain && !effect) {
      const counts = new Map<string, number>();
      for (const operation of operations) {
        counts.set(operation.domain, (counts.get(operation.domain) ?? 0) + 1);
      }
      const domains = Array.from(counts, ([domain, count]) => ({ domain, count }));
      return {
        ...(offset === 0 && { start: operatorBriefing(caller) }),
        domains: domains.slice(offset, offset + limit),
        total: domains.length,
        limit,
        offset,
      };
    }

    const words = query?.toLowerCase().split(' ').filter(Boolean) ?? [];
    const matching = operations.filter((operation) => {
      if (domain && domain !== operation.domain) return false;
      if (effect && effect !== describeEffect(operation.effect)) return false;
      const texts = [operation.id, operation.summary, operation.description];
      return words.every((word) => texts.some((value) => value?.toLowerCase().includes(word)));
    });
    return {
      operations: matching.slice(offset, offset + limit).map((operation) => ({
        id: operation.id,
        summary: operation.summary,
        effect: describeEffect(operation.effect),
        routing: operation.routing,
        localOnly: operation.localOnly ?? false,
      })),
      total: matching.length,
      limit,
      offset,
    };
  }

  private describe(id: string, caller: OperatorCaller) {
    const { query, body, headers, effect, localOnly, secrets, ...metadata } = this.requireOperation(
      id,
      caller,
    );
    return {
      ...metadata,
      targetRule: operatorTargetRule(metadata),
      effect: describeEffect(effect),
      localOnly: localOnly ?? false,
      query: query?.jsonSchema,
      body: body?.jsonSchema,
      headers: headers?.jsonSchema,
      secrets: { response: secrets?.response ?? [], request: secrets?.request ?? [] },
    };
  }

  private requireOperation(id: string, caller: OperatorCaller): OperationCatalogEntry {
    const operation = this.catalog.get(id);
    if (
      operation &&
      (caller.kind !== 'oauth' || this.policy.canDiscover(operation, caller.authority))
    ) {
      if (operation.domain === CODE_DOMAIN && !this.allowsCodeReading(caller)) {
        if (this.waitsForCodeReading(caller)) throw accessChangeWaits();
        throw new OperationError(
          403,
          'CODE_READING_DISABLED',
          'Code reading is turned off in Settings → Operator MCP → Advanced.',
        );
      }
      return operation;
    }

    const suggestions = this.visibleOperations(caller)
      .map((candidate) => ({
        id: candidate.id,
        distance: editDistance(id.slice(0, 128), candidate.id),
      }))
      .sort((a, b) => a.distance - b.distance || a.id.localeCompare(b.id))
      .slice(0, 3)
      .map((candidate) => candidate.id);
    throw new OperationError(
      404,
      'UNKNOWN_OPERATION',
      caller.kind === 'oauth' ? 'Unknown operation.' : `Unknown operation "${id.slice(0, 128)}".`,
      {
        suggestions,
      },
    );
  }

  private validateInput(
    tool: OperationTool,
    operation: OperationCatalogEntry,
    raw: Record<string, unknown>,
  ): OperationCallArgs {
    assertSafeOperatorInput(raw, operation.secrets?.request, operation.secrets?.requestGuidance);

    // The parsed copy is only a shape check. Dispatch and effect use the original wire values.
    parseArgs(tool === 'devchain_operations_read' ? operationReadArgs : operationCallArgs, raw);
    const input = raw as OperationCallArgs;
    if (input.resultOffset) {
      throw new OperationError(
        400,
        'VALIDATION_ERROR',
        'Send the resultId from the result trailer with a nonzero resultOffset.',
      );
    }
    const params = input.params ?? {};
    for (const name of operation.pathParams) {
      if (!Object.hasOwn(params, name) || params[name] === '.' || params[name] === '..') {
        throw new OperationError(
          400,
          'VALIDATION_ERROR',
          `Supply a valid path parameter "${name}".`,
          {
            path: ['params', name],
          },
        );
      }
    }
    for (const key of Object.keys(params)) {
      if (!operation.pathParams.includes(key)) {
        throw new OperationError(400, 'VALIDATION_ERROR', `Unexpected path parameter "${key}".`, {
          path: ['params', key],
        });
      }
    }
    for (const field of ['query', 'body', 'headers'] as const) {
      const value = input[field] ?? {};
      const schema = operation[field];
      if (!schema) {
        if (!asRecord(value) || Object.keys(value).length > 0) {
          throw new OperationError(
            400,
            'VALIDATION_ERROR',
            `This operation takes no ${field} input.`,
            {
              path: [field],
            },
          );
        }
        continue;
      }
      const validation = schema.validate(value);
      if (!validation.valid) {
        throw new OperationError(400, 'VALIDATION_ERROR', validation.errorMessage, {
          path: [field],
        });
      }
    }
    return input;
  }

  private authorize(caller: OperatorCaller, operation: OperationCatalogEntry): void {
    if (caller.kind !== 'local' && operation.localOnly) {
      throw new OperationError(
        403,
        'LOCAL_CALLER_REQUIRED',
        `"${operation.id}" requires a local caller.`,
      );
    }
  }
}

/** What waits for this caller. Nothing waits for a caller that did not come over the bridge. */
function heldAccess(caller: OperatorCaller): OperatorHeldAccess | undefined {
  if (caller.kind !== 'oauth') return caller.held?.();
  const { owner } = caller.authority;
  return owner.kind === 'home' ? owner.held : undefined;
}

/** In a batch, the answer of a write stays, so each read checks its caller itself. */
function assertStillAdmitted(caller: OperatorCaller): void {
  if ('isAdmitted' in caller && caller.isAdmitted?.() === false) denyWorkspace();
}

function accessChangeWaits() {
  const { status, code, message } = ACCESS_CHANGE_WAITS;
  return new OperationError(status, code, message);
}

function describeEffect(effect: OperationCatalogEntry['effect']) {
  return typeof effect === 'function' ? 'dynamic' : effect;
}

function parseArgs<T extends z.ZodTypeAny>(schema: T, input: unknown): z.infer<T> {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  throw new OperationError(400, 'VALIDATION_ERROR', 'Invalid tool arguments.', {
    issues: parsed.error.issues.map(({ path, message }) => ({ path, message })),
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function editDistance(input: string, candidate: string): number {
  let row = Array.from({ length: candidate.length + 1 }, (_, index) => index);
  for (let i = 0; i < input.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < candidate.length; j++) {
      next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + Number(input[i] !== candidate[j])));
    }
    row = next;
  }
  return row[candidate.length];
}
