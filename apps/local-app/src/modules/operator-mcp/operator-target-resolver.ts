import { operatorTargetRequiredRefusal, ROUTED_BINDING_STATES } from '@devchain/shared';
import { Inject, Injectable } from '@nestjs/common';
import { NotFoundError } from '../../common/errors/error-types';
import type { ApiContractSpec } from '../../common/http/api-contract';
import { STORAGE_SERVICE, type StorageService } from '../storage/interfaces/storage.interface';
import { OperationError } from './operator-mcp.error';
import type { OperationCallArgs } from './operator-mcp.tools';

export type OperatorDestination = { kind: 'home' } | { kind: 'remote'; remoteId: string };

type RoutingContract = Pick<ApiContractSpec, 'routing' | 'projectParam' | 'homeOfflineVm'>;
type RoutingInput = Pick<OperationCallArgs, 'target' | 'params' | 'query' | 'body'>;

export type OperatorFallbackTarget = {
  remoteId: string;
  peers: readonly { remoteId: string; name: string }[];
};

export function operatorFallbackTargetRequired(peers: OperatorFallbackTarget['peers']) {
  const { status, code, message, details } = operatorTargetRequiredRefusal(peers);
  return new OperationError(status, code, message, details);
}

export const OPERATOR_TARGET_RULES: Record<RoutingContract['routing'], string> = {
  home: 'Runs at home and rejects a target.',
  project:
    'Use a project ID in the target or route inputs to select its owner, or supply a remote ID when no project is named.',
  instance:
    'Uses the named project’s owner or the specified remote and defaults to home when neither is supplied.',
};

/** The target rule that the operation catalog shows for an operation. */
export function operatorTargetRule(operation: Pick<RoutingContract, 'routing' | 'homeOfflineVm'>) {
  return operation.homeOfflineVm
    ? 'When home is online, omit target. While home is offline, a VM answers for its own projects. Set target.remoteId when multiple VMs are available.'
    : OPERATOR_TARGET_RULES[operation.routing];
}

@Injectable()
export class OperatorTargetResolver {
  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: Pick<
      StorageService,
      | 'getRemoteProjectBinding'
      | 'listRemoteProjectBindings'
      | 'listRemoteOperations'
      | 'getProject'
      | 'getEpic'
      | 'isProjectAbandoned'
    >,
  ) {}

  async resolve(
    operation: RoutingContract,
    input: RoutingInput,
    fallback?: OperatorFallbackTarget,
  ): Promise<OperatorDestination> {
    let { target } = input;
    const { params, query, body } = input;
    if (operation.routing === 'home' && !(fallback && operation.homeOfflineVm)) {
      if (fallback) throw new OperationError(503, 'HOME_OFFLINE', 'Home DevChain is offline.');
      if (target !== undefined) {
        throw new OperationError(400, 'TARGET_NOT_ALLOWED', OPERATOR_TARGET_RULES.home);
      }
      return { kind: 'home' };
    }

    if (fallback) {
      if (
        target?.remoteId === undefined
          ? fallback.peers.length > 1
          : target.remoteId !== fallback.remoteId
      ) {
        throw operatorFallbackTargetRequired(fallback.peers);
      }
      target = target?.projectId === undefined ? undefined : { projectId: target.projectId };
    }

    const bodyProjectId =
      body !== null && typeof body === 'object' && 'projectId' in body ? body.projectId : undefined;
    const projectIds = new Set(
      [
        target?.projectId,
        params?.[operation.projectParam ?? 'projectId'],
        query?.projectId,
        bodyProjectId,
      ].filter((value): value is string => typeof value === 'string' && value.length > 0),
    );
    if (projectIds.size > 1) {
      throw new OperationError(400, 'TARGET_MISMATCH', 'The supplied project IDs must agree.');
    }
    const [projectId] = projectIds;

    if (projectId !== undefined) {
      const binding = await this.storage.getRemoteProjectBinding(projectId);
      const remoteId =
        binding && ROUTED_BINDING_STATES.has(binding.state) ? binding.remoteId : undefined;
      if (fallback && remoteId !== undefined) {
        throw new OperationError(
          400,
          'TARGET_MISMATCH',
          'The project is owned by another instance.',
        );
      }
      if (target?.remoteId !== undefined && target.remoteId !== remoteId) {
        throw new OperationError(400, 'TARGET_MISMATCH', 'The remote target must own the project.');
      }
      if (fallback && !(await this.vmOwnsProject(projectId))) {
        throw new OperationError(
          404,
          'PROJECT_NOT_ON_VM',
          'Home DevChain is offline. The project is not on this VM.',
          { peers: fallback.peers },
        );
      }
      return remoteId === undefined ? { kind: 'home' } : { kind: 'remote', remoteId };
    }

    if (target?.remoteId !== undefined) {
      return { kind: 'remote', remoteId: target.remoteId };
    }
    if (operation.routing === 'project' && !fallback) {
      throw new OperationError(400, 'TARGET_REQUIRED', OPERATOR_TARGET_RULES.project);
    }
    return { kind: 'home' };
  }

  /**
   * Whether a call that runs at home names one of these VMs: by its ID, by an operation on it, by
   * a project that has it, or by an epic of this project. A project operation reaches its VM only
   * through its route, so a project that still runs at home is no reason there.
   */
  async namesVm(
    { routing }: RoutingContract,
    { params, query, body }: RoutingInput,
    remoteIds: ReadonlySet<string>,
  ): Promise<boolean> {
    const ids = new Set(remoteIds);
    const limit = Number.MAX_SAFE_INTEGER;
    for (const remoteId of remoteIds)
      for (const { id } of await this.storage.listRemoteOperations({ remoteId, limit }))
        ids.add(id);
    if (routing === 'home')
      for (const { projectId, remoteId } of await this.storage.listRemoteProjectBindings())
        if (remoteIds.has(remoteId)) ids.add(projectId);
    if (routing === 'home')
      for (const id of Object.values(params ?? {})) if (await this.hasEpicIn(id, ids)) return true;
    const names = (value: unknown): boolean =>
      typeof value === 'string'
        ? ids.has(value)
        : value !== null && typeof value === 'object' && Object.values(value).some(names);
    return names([params, query, body]);
  }

  private async hasEpicIn(epicId: string, projectIds: ReadonlySet<string>): Promise<boolean> {
    try {
      return projectIds.has((await this.storage.getEpic(epicId)).projectId);
    } catch (error) {
      if (error instanceof NotFoundError) return false;
      throw error;
    }
  }

  /**
   * Whether this fallback VM still owns the project: its row exists and the VM has not recorded
   * it as abandoned. After a forced disconnect the VM keeps the rows, and they go stale.
   */
  private async vmOwnsProject(projectId: string): Promise<boolean> {
    try {
      await this.storage.getProject(projectId);
    } catch (error) {
      if (error instanceof NotFoundError) return false;
      throw error;
    }
    return !(await this.storage.isProjectAbandoned(projectId));
  }
}
