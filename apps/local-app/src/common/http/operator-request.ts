import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyRequest } from 'fastify';

export type OperatorRequestCaller =
  | { kind: 'local' | 'token' | 'link' | 'proxy'; isAdmitted?: () => boolean }
  | { kind: 'helper'; connectionId: string; isAdmitted?: () => boolean }
  | {
      kind: 'oauth';
      connectionId: string;
      access: () => 'read' | 'full' | 'routine' | 'forwarded';
    };

const operatorRequests = new WeakMap<FastifyRequest, OperatorRequestCaller>();

export function markOperatorRequest(request: FastifyRequest, caller: OperatorRequestCaller): void {
  operatorRequests.set(request, caller);
}

export function operatorRequestCaller(request: FastifyRequest): OperatorRequestCaller | undefined {
  return operatorRequests.get(request);
}

export function isOperatorRequest(request: FastifyRequest | undefined): boolean {
  return request !== undefined && operatorRequests.has(request);
}

const waitPermits = new WeakSet<FastifyRequest>();

/** Lets the handler of `request` hold it open. Never call this for an untrusted sender. */
export function grantWaitPermit(request: FastifyRequest): void {
  waitPermits.add(request);
}

export function hasWaitPermit(request: FastifyRequest): boolean {
  return waitPermits.has(request);
}

interface OperatorExecution {
  operationId: string;
  filter: { projectIds: readonly string[]; workspaceIds: readonly string[] } | null;
  workspaceByProject: ReadonlyMap<string, string>;
  beforeDispatch(): Promise<unknown>;
  assertWrite(projectId?: string): void;
  eventFilter(): (name: string, payload: unknown) => boolean;
  messageFilter(): (row: { projectId: string; agentId: string; senderAgentId?: string }) => boolean;
}

const execution = new AsyncLocalStorage<OperatorExecution & { active: boolean }>();

// Only the internal REST injection carries this authority. Timers and later agent work
// must not inherit a completed call's filters or its admission checks.
export async function runOperatorExecution<T>(
  scope: OperatorExecution,
  run: () => Promise<T>,
): Promise<T> {
  const active = { ...scope, active: true };
  try {
    return await execution.run(active, run);
  } finally {
    active.active = false;
  }
}

export function operatorExecution(operationId?: string) {
  const current = execution.getStore();
  if (!current?.active || (operationId && current.operationId !== operationId)) return;
  return current;
}

/** An empty project map filters out every row. Only an unfiltered call returns undefined. */
export function operatorProjectFilter(operationId: string) {
  const scope = operatorExecution(operationId);
  return scope?.filter ? scope.workspaceByProject : undefined;
}

// Directory publication writes its own settings after commit, when the request's
// pre-move or pre-deletion ownership check no longer applies.
export function publishCommittedOperatorDirectory(notify: () => void): void {
  execution.exit(notify);
}
