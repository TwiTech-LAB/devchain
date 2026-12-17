import { Inject, Injectable } from '@nestjs/common';
import { AppError, NotFoundError, ValidationError } from '../../../common/errors/error-types';
import { AGENT_DISABLED_DELIVERY_ERROR } from '../../sessions/services/message-pool.types';
import {
  STORAGE_SERVICE,
  type ProjectStorage,
  type TrackStorage,
} from '../../storage/interfaces/storage.interface';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { TracksService, type TrackMergeResult } from '../../tracks/tracks.service';
import type { MobileRpcParams, MobileRpcResult } from './mobile-rpc-contract.generated';
import { resolveMobileTrackScope } from './mobile-track-scope';
import type { RpcCryptoContext } from './tunnel-rpc-crypto.service';

type Operation = MobileRpcResult<'board.getTrackOperation'>;
type Handle = MobileRpcResult<'board.createTrack'>;
type Completed = Extract<Operation, { status: 'completed' }>;
type Request =
  | { action: 'create'; name: string }
  | { action: 'merge'; trackId: string; expectedHead: string; removeAfterMerge: boolean }
  | { action: 'sendConflictBrief' | 'remove'; trackId: string };

interface Entry {
  fingerprint: string;
  handle: Promise<Handle>;
  operation: Operation;
}

const MAX_OPERATIONS = 500;
const SAFE_CODES = new Set([
  'TRACK_NOT_ACTIVE',
  'TRACK_OWNER_MISSING',
  'TRACK_NO_CONFLICTS',
  'AGENT_DISABLED',
  'PROJECT_FROZEN',
  'PROJECT_REMOTE',
  'LANES_FROZEN',
  'GIT_NOT_OWNED',
  'GIT_OWNERSHIP_UNKNOWN',
  'GIT_SYNC_IGNORES_PENDING',
  'BASE_REF_REQUIRED',
  'BASE_MUST_BE_BRANCH',
  'WORKTREE_WRONG_BRANCH',
  'WORKTREE_STATE_UNKNOWN',
  'WORKTREE_PREVIEW_UNAVAILABLE',
  'WORKTREE_INVALID_NAME',
  'WORKTREE_NAME_EXISTS',
  'WORKTREE_PATH_EXISTS',
  'WORKTREE_LIMIT_REACHED',
  'WORKTREE_NOT_FOUND',
  'WORKTREE_DIRTY',
  'WORKTREE_LOCAL_ENV',
  'WORKTREE_RELEASE_FAILED',
  'WORKTREE_GIT_FAILED',
  'WORKTREE_SETUP_FAILED',
  'MERGE_IN_PROGRESS',
]);

function safeCode(code: string, fallback = 'TRACK_OPERATION_FAILED'): string {
  return SAFE_CODES.has(code) ? code : fallback;
}

function failureCode(error: unknown): string {
  if (error instanceof NotFoundError && error.resource === 'Track') return 'TRACK_NOT_FOUND';
  if (!(error instanceof AppError)) return 'TRACK_OPERATION_FAILED';
  if (error.code === 'conflict') return 'TRACK_CONFLICT';
  if (error.code === 'validation_error') return 'TRACK_INVALID_INPUT';
  return safeCode(error.code);
}

const RPC_MESSAGES = new Map([
  ['forbidden', 'Workspace access denied'],
  ['not_found', 'Not found'],
  ['WORKSPACE_DEVICE_PAIRING_REQUIRED', 'Pair this phone before managing tracks.'],
  ['WORKSPACE_E2EE_UNAVAILABLE', 'Encryption is unavailable.'],
  ['PROJECT_FROZEN', 'Project is frozen for a remote handoff.'],
  ['TRACK_OPERATION_BUSY', 'Too many track operations are running.'],
  ['TRACK_OPERATION_CONFLICT', 'Operation ID already used for a different request.'],
]);

// The general JSON-RPC mapper forwards messages and details verbatim, including Git diagnostics.
export function safeTrackRpcError(error: unknown): AppError {
  if (error instanceof AppError) {
    if (error instanceof NotFoundError && error.resource === 'Operation') {
      return new AppError('Not found', 'not_found', 404, { code: 'TRACK_OPERATION_NOT_FOUND' });
    }
    if (
      error.details?.code === 'TRACK_NOT_FOUND' ||
      (error instanceof NotFoundError && error.resource === 'Track')
    ) {
      return new ValidationError('Track not found', { code: 'TRACK_NOT_FOUND' });
    }
    const message = RPC_MESSAGES.get(error.code);
    if (message) return new AppError(message, error.code, error.statusCode);
  }
  return new AppError('Track request failed.', failureCode(error));
}

function safeConflictPath(file: unknown): file is string {
  return (
    typeof file === 'string' &&
    file.trim().length > 0 &&
    !/^(?:[\\/]|[A-Za-z]:)/.test(file) &&
    !/[\0\r\n]/.test(file) &&
    !file.split(/[\\/]/).includes('..')
  );
}

function mergeResult(operationId: string, result: TrackMergeResult): Completed {
  const base = { operationId, status: 'completed', action: 'merge' } as const;
  const { outcome } = result;
  if (outcome === 'conflicts') {
    return { ...base, outcome, files: (result.files ?? []).filter(safeConflictPath) };
  }
  if (outcome !== 'merged' && outcome !== 'nothing_to_merge') return { ...base, outcome };
  const { removal } = result;
  if (!removal) return { ...base, outcome };
  return {
    ...base,
    outcome,
    removal:
      removal.outcome === 'removed'
        ? { outcome: 'removed', trackId: removal.trackId }
        : { outcome: 'failed', errorCode: safeCode(removal.error, 'TRACK_REMOVE_FAILED') },
  };
}

function normalize(action: Operation['action'], params: Record<string, unknown>): Request {
  if (action === 'create') return { action, name: (params.name as string).trim() };
  const trackId = params.trackId as string;
  if (action !== 'merge') return { action, trackId };
  const { expectedHead, removeAfterMerge = false } = params as MobileRpcParams<'board.mergeTrack'>;
  return { action, trackId, expectedHead: expectedHead.toLowerCase(), removeAfterMerge };
}

@Injectable()
export class MobileTrackRpcService {
  private readonly operations = new Map<string, Entry>();

  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: Pick<TrackStorage, 'getTrack'> & Pick<ProjectStorage, 'getProject'>,
    private readonly tracks: TracksService,
    private readonly gate: ProjectWriteGate,
  ) {}

  private authorize(projectId: string, ctx?: RpcCryptoContext): string {
    if (!ctx?.senderKid)
      throw new AppError('Missing sender', 'WORKSPACE_DEVICE_PAIRING_REQUIRED', 409);
    if (this.gate.getRemoteOwner(projectId)) throw new NotFoundError('Project');
    return ctx.senderKid;
  }

  async details(
    params: Record<string, unknown>,
    ctx?: RpcCryptoContext,
  ): Promise<MobileRpcResult<'board.getTrackDetails'>> {
    const { projectId, trackId } = params as MobileRpcParams<'board.getTrackDetails'>;
    this.authorize(projectId, ctx);
    const { track } = await resolveMobileTrackScope(this.storage, projectId, trackId);
    if (!track) throw new NotFoundError('Track');
    return this.tracks.review(track);
  }

  private key(projectId: string, operationId: string, ctx?: RpcCryptoContext): string {
    return JSON.stringify([this.authorize(projectId, ctx), projectId, operationId]);
  }

  async operation(params: Record<string, unknown>, ctx?: RpcCryptoContext): Promise<Operation> {
    const { projectId, operationId } = params as MobileRpcParams<'board.getTrackOperation'>;
    const key = this.key(projectId, operationId, ctx);
    // Single-workspace authorization skips the project lookup. A missing project
    // must not look like a successful management probe.
    await this.storage.getProject(projectId);
    const entry = this.operations.get(key);
    if (!entry) throw new NotFoundError('Operation');
    return entry.operation;
  }

  async start(
    action: Operation['action'],
    params: Record<string, unknown>,
    ctx?: RpcCryptoContext,
  ): Promise<Handle> {
    const { projectId, operationId } = params as MobileRpcParams<'board.getTrackOperation'>;
    const key = this.key(projectId, operationId, ctx);
    const request = normalize(action, params);
    const fingerprint = JSON.stringify(request);
    const prior = this.operations.get(key);
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        throw new AppError('Operation ID reused', 'TRACK_OPERATION_CONFLICT', 409);
      return prior.handle;
    }
    // Admission precedes the acknowledgement, even when the project queue is busy.
    this.gate.assertWritable(projectId);
    if (this.operations.size >= MAX_OPERATIONS) {
      const oldest = [...this.operations].find(([, entry]) => entry.operation.status !== 'pending');
      if (!oldest) throw new AppError('Operations busy', 'TRACK_OPERATION_BUSY', 409);
      this.operations.delete(oldest[0]);
    }

    // Reserve synchronously. Concurrent retries share the same live-scope check and acknowledgement.
    const entry: Entry = {
      fingerprint,
      operation: { operationId, status: 'pending', action },
      handle: Promise.resolve().then(async () => {
        if (request.action !== 'create') {
          await resolveMobileTrackScope(this.storage, projectId, request.trackId);
        }
        return { operationId };
      }),
    };
    this.operations.set(key, entry);
    try {
      await entry.handle;
    } catch (error) {
      this.operations.delete(key);
      throw error;
    }

    void this.execute(projectId, operationId, request).then(
      (operation) => {
        entry.operation = operation;
      },
      (error: unknown) => {
        entry.operation = { operationId, action, status: 'failed', errorCode: failureCode(error) };
      },
    );
    return entry.handle;
  }

  private async execute(
    projectId: string,
    operationId: string,
    request: Request,
  ): Promise<Completed> {
    const base = { operationId, status: 'completed' } as const;
    const { action } = request;
    switch (action) {
      case 'create': {
        const { id, name, baseBranch } = await this.tracks.create(projectId, {
          name: request.name,
          launch: 'none',
        });
        return { ...base, action, outcome: 'created', trackId: id, name, baseBranch };
      }
      case 'merge':
        return mergeResult(
          operationId,
          await this.tracks.merge(
            projectId,
            request.trackId,
            request.expectedHead,
            request.removeAfterMerge,
          ),
        );
      case 'remove': {
        const { trackId } = await this.tracks.removeActive(projectId, request.trackId);
        return { ...base, action, outcome: 'removed', trackId };
      }
      case 'sendConflictBrief': {
        const { results } = await this.tracks.sendConflictBrief(projectId, request.trackId);
        const recipient = results.length === 1 ? results[0] : undefined;
        if (recipient?.error === AGENT_DISABLED_DELIVERY_ERROR)
          throw new AppError('Owner disabled', 'AGENT_DISABLED', 409);
        return { ...base, action, outcome: recipient?.status ?? 'unconfirmed' };
      }
    }
  }
}
