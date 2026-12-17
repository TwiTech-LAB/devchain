import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyRequest } from 'fastify';

const operatorRequests = new WeakSet<FastifyRequest>();

export function markOperatorRequest(request: FastifyRequest): void {
  operatorRequests.add(request);
}

export function isOperatorRequest(request: FastifyRequest | undefined): boolean {
  return request !== undefined && operatorRequests.has(request);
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
