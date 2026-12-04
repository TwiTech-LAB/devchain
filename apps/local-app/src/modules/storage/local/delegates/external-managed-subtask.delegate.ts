import type {
  IntegrationStorage,
  ManagedSubtaskRemovalEventFactory,
} from '../../interfaces/storage.interface';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from '../../../../common/errors/error-types';
import {
  epics,
  externalManagedSubtaskLinks,
  externalTaskLinks,
  integrationConnections,
} from '../../db/schema';
import type {
  ConfirmExternalManagedSubtaskLink,
  ConfirmExternalManagedSubtaskLinkResult,
  CreateExternalManagedSubtaskLink,
  ExternalManagedSubtaskLink,
  IntegrationProvider,
  UpdateExternalManagedSubtaskLink,
} from '../../models/domain.models';
import {
  isOrdinaryExternalTaskLink,
  MANAGED_PROJECTION_SOURCE_CHANGED,
} from '../../models/domain.models';
import {
  managedSubtaskFenceMatches,
  transitionManagedSubtask,
} from '../../models/managed-subtask-state';
import type {
  ManagedSubtaskEvent,
  ManagedSubtaskFence,
  ManagedSubtaskPlainUpdate,
  ManagedSubtaskState,
} from '../../models/managed-subtask-state';
import { isSqliteUniqueConstraint } from '../helpers/storage-helpers';
import { BaseStorageDelegate, type StorageDelegateContext } from './base-storage.delegate';
import type { PreparedEvent } from '../../../events/services/durable-event-registry.service';

export class ExternalManagedSubtaskStorageDelegate
  extends BaseStorageDelegate
  implements
    Pick<
      IntegrationStorage,
      | 'createExternalManagedSubtaskLink'
      | 'getExternalManagedSubtaskLink'
      | 'listExternalManagedSubtaskLinksByProvider'
      | 'listExternalManagedSubtaskLinksByConnection'
      | 'listExternalManagedSubtaskLinksForEpicSnapshot'
      | 'listExternalManagedSubtaskLinksByParentSourceLink'
      | 'updateExternalManagedSubtaskLink'
      | 'transitionExternalManagedSubtaskLink'
      | 'findRecognizedManagedSubtask'
      | 'confirmExternalManagedSubtaskLink'
      | 'removeExternalManagedSubtaskLink'
    >
{
  constructor(
    context: StorageDelegateContext,
    private readonly appendEvent: (event: PreparedEvent) => void,
  ) {
    super(context);
  }

  async createExternalManagedSubtaskLink(
    data: CreateExternalManagedSubtaskLink,
  ): Promise<ExternalManagedSubtaskLink> {
    return this.txRunner.runImmediateQueued(() => {
      const normalized = this.validateCreateSync(data);
      const now = new Date().toISOString();
      const row: ExternalManagedSubtaskLink = {
        ...normalized,
        id: randomUUID(),
        remoteTaskId: null,
        remoteKey: null,
        confirmedVersion: null,
        confirmedFingerprint: null,
        operationPhase: 'pre_dispatch',
        safeErrorCode: null,
        retryAt: null,
        tombstoneState: 'active',
        tombstonedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      try {
        this.db.insert(externalManagedSubtaskLinks).values(row).run();
      } catch (error) {
        if (isSqliteUniqueConstraint(error)) {
          throw new ConflictError('Managed subtask projection already exists.', {
            epicIdSnapshot: row.epicIdSnapshot,
            parentSourceLinkIdSnapshot: row.parentSourceLinkIdSnapshot,
          });
        }
        throw error;
      }
      return row;
    });
  }

  async getExternalManagedSubtaskLink(id: string): Promise<ExternalManagedSubtaskLink> {
    return this.getSync(id);
  }

  async listExternalManagedSubtaskLinksByProvider(
    provider: IntegrationProvider,
  ): Promise<ExternalManagedSubtaskLink[]> {
    return this.db
      .select()
      .from(externalManagedSubtaskLinks)
      .where(eq(externalManagedSubtaskLinks.provider, provider))
      .orderBy(
        asc(externalManagedSubtaskLinks.createdAt),
        asc(externalManagedSubtaskLinks.id),
      ) as Promise<ExternalManagedSubtaskLink[]>;
  }

  async listExternalManagedSubtaskLinksByConnection(
    connectionId: string,
  ): Promise<ExternalManagedSubtaskLink[]> {
    return this.db
      .select()
      .from(externalManagedSubtaskLinks)
      .where(eq(externalManagedSubtaskLinks.connectionIdSnapshot, connectionId.trim()))
      .orderBy(
        asc(externalManagedSubtaskLinks.createdAt),
        asc(externalManagedSubtaskLinks.id),
      ) as Promise<ExternalManagedSubtaskLink[]>;
  }

  async listExternalManagedSubtaskLinksForEpicSnapshot(
    epicIdSnapshot: string,
  ): Promise<ExternalManagedSubtaskLink[]> {
    return this.db
      .select()
      .from(externalManagedSubtaskLinks)
      .where(eq(externalManagedSubtaskLinks.epicIdSnapshot, epicIdSnapshot))
      .orderBy(
        asc(externalManagedSubtaskLinks.createdAt),
        asc(externalManagedSubtaskLinks.id),
      ) as Promise<ExternalManagedSubtaskLink[]>;
  }

  async listExternalManagedSubtaskLinksByParentSourceLink(
    parentSourceLinkId: string,
  ): Promise<ExternalManagedSubtaskLink[]> {
    return this.db
      .select()
      .from(externalManagedSubtaskLinks)
      .where(eq(externalManagedSubtaskLinks.parentSourceLinkIdSnapshot, parentSourceLinkId))
      .orderBy(
        asc(externalManagedSubtaskLinks.createdAt),
        asc(externalManagedSubtaskLinks.id),
      ) as Promise<ExternalManagedSubtaskLink[]>;
  }

  async updateExternalManagedSubtaskLink(
    id: string,
    data: UpdateExternalManagedSubtaskLink,
  ): Promise<ExternalManagedSubtaskLink> {
    return this.txRunner.runImmediateQueued(() =>
      this.writeUpdate(this.getSync(id), data, new Date().toISOString()),
    );
  }

  async transitionExternalManagedSubtaskLink(
    id: string,
    event: ManagedSubtaskEvent,
    plainFields: ManagedSubtaskPlainUpdate = {},
  ): Promise<ExternalManagedSubtaskLink> {
    return this.txRunner.runImmediateQueued(() => {
      const current = this.getSync(id);
      const now = new Date().toISOString();
      const state = this.requireTransition(current, event, now);
      const { connectionIdSnapshot, connectionGeneration } = plainFields;
      if (
        'observedFence' in event &&
        ((connectionIdSnapshot !== undefined &&
          connectionIdSnapshot.trim() !== current.connectionIdSnapshot) ||
          (connectionGeneration !== undefined &&
            connectionGeneration !== current.connectionGeneration))
      ) {
        throw new ConflictError('Managed subtask proof cannot move the connection fence.', {
          managedLinkId: id,
          event: event.type,
          reason: 'connection_generation_changed',
        });
      }
      return this.writeUpdate(
        current,
        {
          ...plainFields,
          ...(event.type === 'desired_changed'
            ? { desiredVersion: event.version, desiredFingerprint: event.fingerprint }
            : {}),
        },
        now,
        state,
      );
    });
  }

  private requireTransition(
    row: ExternalManagedSubtaskLink,
    event: ManagedSubtaskEvent,
    now: string,
  ): ManagedSubtaskState {
    const result = transitionManagedSubtask(row, event, now);
    if (!result.allowed) {
      throw new ConflictError('Managed subtask state does not allow this transition.', {
        managedLinkId: row.id,
        event: event.type,
        reason: result.reason,
      });
    }
    return result.state;
  }

  private writeState(
    id: string,
    data: UpdateExternalManagedSubtaskLink,
    updatedAt: string,
    state?: ManagedSubtaskState,
  ): void {
    const update = this.normalizeUpdate(data, state);
    this.db
      .update(externalManagedSubtaskLinks)
      .set({ ...update, updatedAt })
      .where(eq(externalManagedSubtaskLinks.id, id))
      .run();
  }

  private writeUpdate(
    current: ExternalManagedSubtaskLink,
    data: UpdateExternalManagedSubtaskLink,
    updatedAt: string,
    state?: ManagedSubtaskState,
  ): ExternalManagedSubtaskLink {
    this.writeState(current.id, data, updatedAt, state);
    const updated = this.getSync(current.id);
    if (updated.connectionIdSnapshot !== current.connectionIdSnapshot && updated.remoteTaskId) {
      // A link names only a live connection; one that is gone leaves it detached.
      const connection = this.db
        .select({ id: integrationConnections.id })
        .from(integrationConnections)
        .where(eq(integrationConnections.id, updated.connectionIdSnapshot))
        .get();
      this.db
        .update(externalTaskLinks)
        .set({ connectionId: connection?.id ?? null, updatedAt })
        .where(
          and(
            eq(externalTaskLinks.epicId, updated.epicIdSnapshot),
            eq(externalTaskLinks.provider, updated.provider),
            eq(externalTaskLinks.remoteScopeKey, updated.remoteScopeKey),
            eq(externalTaskLinks.remoteTaskId, updated.remoteTaskId),
            sql`json_extract(${externalTaskLinks.sourceSnapshot}, '$.managedProjectionId') = ${updated.id}`,
          ),
        )
        .run();
    }
    return updated;
  }

  async findRecognizedManagedSubtask(
    epicId: string,
    provider: IntegrationProvider,
    remoteScopeKey: string,
    remoteTaskId: string,
  ): Promise<ExternalManagedSubtaskLink | null> {
    const row = this.db
      .select({ managed: externalManagedSubtaskLinks })
      .from(externalTaskLinks)
      .innerJoin(
        externalManagedSubtaskLinks,
        and(
          eq(externalManagedSubtaskLinks.epicIdSnapshot, externalTaskLinks.epicId),
          eq(externalManagedSubtaskLinks.provider, externalTaskLinks.provider),
          eq(externalManagedSubtaskLinks.remoteScopeKey, externalTaskLinks.remoteScopeKey),
          eq(externalManagedSubtaskLinks.remoteTaskId, externalTaskLinks.remoteTaskId),
        ),
      )
      .where(
        and(
          eq(externalTaskLinks.epicId, epicId),
          eq(externalTaskLinks.provider, provider),
          eq(externalTaskLinks.remoteScopeKey, remoteScopeKey),
          eq(externalTaskLinks.remoteTaskId, remoteTaskId),
          eq(externalManagedSubtaskLinks.epicId, epicId),
          eq(externalManagedSubtaskLinks.operationPhase, 'confirmed'),
          eq(externalManagedSubtaskLinks.tombstoneState, 'active'),
        ),
      )
      .limit(1)
      .get();
    return (row?.managed as ExternalManagedSubtaskLink | undefined) ?? null;
  }

  async confirmExternalManagedSubtaskLink(
    data: ConfirmExternalManagedSubtaskLink,
  ): Promise<ConfirmExternalManagedSubtaskLinkResult> {
    return this.txRunner.runImmediateQueued(() => {
      const managed = this.getSync(data.managedLinkId);
      if (!managed.epicId) {
        throw new ConflictError('Managed subtask no longer has a live local Epic.', {
          managedLinkId: managed.id,
          tombstoneState: managed.tombstoneState,
        });
      }
      const now = new Date().toISOString();
      const state = this.requireTransition(
        managed,
        { type: 'confirmed', observedFence: data.observedFence },
        now,
      );
      const remoteTaskId = data.remoteTaskId.trim();
      const remoteKey = data.remoteKey.trim();
      const confirmedFingerprint = data.confirmedFingerprint.trim();
      if (
        !remoteTaskId ||
        !remoteKey ||
        !confirmedFingerprint ||
        data.confirmedVersion < 1 ||
        !data.sourceSnapshot ||
        typeof data.sourceSnapshot !== 'object' ||
        Array.isArray(data.sourceSnapshot)
      ) {
        throw new ValidationError('Confirmed remote identity and version are required.');
      }
      this.assertExactOwnershipProof(managed, data.sourceSnapshot);

      const ownedEpic = this.db
        .select({ projectId: epics.projectId })
        .from(epics)
        .where(eq(epics.id, managed.epicIdSnapshot))
        .limit(1)
        .get();
      if (!ownedEpic) {
        throw new NotFoundError('Epic', managed.epicIdSnapshot);
      }

      // The ordinary link is scoped to the managed subtask's local project:
      // another project linking the same remote child never blocks this
      // confirmation, and only a same-project link to a different Epic is a
      // conflict.
      let externalTaskLink = this.db
        .select()
        .from(externalTaskLinks)
        .where(
          and(
            eq(externalTaskLinks.projectId, ownedEpic.projectId),
            eq(externalTaskLinks.provider, managed.provider),
            eq(externalTaskLinks.remoteScopeKey, managed.remoteScopeKey),
            eq(externalTaskLinks.remoteTaskId, remoteTaskId),
          ),
        )
        .limit(1)
        .get();
      if (externalTaskLink && externalTaskLink.epicId !== managed.epicIdSnapshot) {
        throw new ConflictError('Remote task identity is already linked to another Epic.', {
          managedLinkId: managed.id,
          linkedEpicId: externalTaskLink.epicId,
        });
      }

      if (!externalTaskLink) {
        externalTaskLink = {
          id: randomUUID(),
          epicId: managed.epicIdSnapshot,
          projectId: ownedEpic.projectId,
          connectionId: managed.connectionIdSnapshot,
          provider: managed.provider,
          remoteScopeKey: managed.remoteScopeKey,
          remoteTaskId,
          sourceSnapshot: {
            ...data.sourceSnapshot,
            managedProjectionId: managed.id,
            ownershipToken: managed.ownershipToken,
          },
          createdAt: now,
          updatedAt: now,
        };
        this.db.insert(externalTaskLinks).values(externalTaskLink).run();
      }

      return {
        managedLink: this.writeUpdate(
          managed,
          {
            remoteTaskId,
            remoteKey,
            confirmedVersion: data.confirmedVersion,
            confirmedFingerprint,
          },
          now,
          state,
        ),
        externalTaskLink:
          externalTaskLink as ConfirmExternalManagedSubtaskLinkResult['externalTaskLink'],
      };
    });
  }

  async removeExternalManagedSubtaskLink(
    id: string,
    observedFence?: ManagedSubtaskFence,
    eventFactory?: ManagedSubtaskRemovalEventFactory,
  ): Promise<boolean> {
    return this.txRunner.runImmediateQueued(() => {
      const managed = this.db
        .select()
        .from(externalManagedSubtaskLinks)
        .where(eq(externalManagedSubtaskLinks.id, id))
        .limit(1)
        .get() as ExternalManagedSubtaskLink | undefined;
      if (!managed) {
        return false;
      }
      if (observedFence && !managedSubtaskFenceMatches(managed, observedFence)) {
        throw new ConflictError('Managed subtask removal proof has a stale connection fence.', {
          managedLinkId: id,
          reason: 'connection_generation_changed',
        });
      }
      if (managed.remoteTaskId) {
        this.db
          .delete(externalTaskLinks)
          .where(
            and(
              eq(externalTaskLinks.epicId, managed.epicIdSnapshot),
              eq(externalTaskLinks.provider, managed.provider),
              eq(externalTaskLinks.remoteScopeKey, managed.remoteScopeKey),
              eq(externalTaskLinks.remoteTaskId, managed.remoteTaskId),
            ),
          )
          .run();
      }
      this.db
        .delete(externalManagedSubtaskLinks)
        .where(eq(externalManagedSubtaskLinks.id, managed.id))
        .run();
      if (eventFactory) {
        const connection = this.db
          .select({ projectId: integrationConnections.projectId })
          .from(integrationConnections)
          .where(
            and(
              eq(integrationConnections.id, managed.connectionIdSnapshot),
              eq(integrationConnections.provider, managed.provider),
            ),
          )
          .get();
        if (connection?.projectId) {
          this.appendEvent(
            eventFactory({
              epicId: managed.epicIdSnapshot,
              provider: managed.provider,
              connectionId: managed.connectionIdSnapshot,
            }),
          );
        }
      }
      return true;
    });
  }

  handleConnectionMutationSync(
    connectionId: string,
    provider: IntegrationProvider,
    acknowledgeOrphanRisk: boolean,
  ): void {
    const risky = this.db
      .select()
      .from(externalManagedSubtaskLinks)
      .where(
        and(
          eq(externalManagedSubtaskLinks.connectionIdSnapshot, connectionId),
          eq(externalManagedSubtaskLinks.provider, provider),
          inArray(externalManagedSubtaskLinks.operationPhase, [
            'dispatch_admitted',
            'outcome_unknown',
          ]),
        ),
      )
      .all();
    if (risky.length === 0) {
      return;
    }
    if (!acknowledgeOrphanRisk) {
      throw new ConflictError(
        'Connection change requires acknowledgement of unresolved managed-subtask outcomes.',
        {
          connectionId,
          provider,
          reason: 'orphan_risk_ack_required',
          affectedCount: risky.length,
        },
      );
    }
    const now = new Date().toISOString();
    for (const row of risky) {
      const state = this.requireTransition(row, { type: 'orphan_risk_acknowledged' }, now);
      if (state.tombstoneState !== row.tombstoneState) {
        this.writeState(row.id, {}, now, state);
      }
    }
  }

  private getSync(id: string): ExternalManagedSubtaskLink {
    const row = this.db
      .select()
      .from(externalManagedSubtaskLinks)
      .where(eq(externalManagedSubtaskLinks.id, id))
      .limit(1)
      .get();
    if (!row) {
      throw new NotFoundError('Managed subtask link', id);
    }
    return row as ExternalManagedSubtaskLink;
  }

  private validateCreateSync(
    data: CreateExternalManagedSubtaskLink,
  ): CreateExternalManagedSubtaskLink {
    const required = {
      epicId: data.epicId.trim(),
      epicIdSnapshot: data.epicIdSnapshot.trim(),
      parentEpicIdSnapshot: data.parentEpicIdSnapshot.trim(),
      parentSourceLinkIdSnapshot: data.parentSourceLinkIdSnapshot.trim(),
      connectionIdSnapshot: data.connectionIdSnapshot.trim(),
      remoteScopeKey: data.remoteScopeKey.trim(),
      workAreaRemoteId: data.workAreaRemoteId.trim(),
      parentRemoteTaskId: data.parentRemoteTaskId.trim(),
      ownershipToken: data.ownershipToken.trim(),
      desiredFingerprint: data.desiredFingerprint.trim(),
    };
    if (Object.values(required).some((value) => !value)) {
      throw new ValidationError('Managed subtask ownership and desired-state fields are required.');
    }
    if (required.epicId !== required.epicIdSnapshot) {
      throw new ValidationError('Managed subtask Epic identity snapshot must match its live Epic.');
    }
    if (data.connectionGeneration < 1 || data.syncSettingRevision < 1 || data.desiredVersion < 1) {
      throw new ValidationError('Managed subtask generations and versions must be positive.');
    }

    const epic = this.db
      .select({ id: epics.id, parentId: epics.parentId, projectId: epics.projectId })
      .from(epics)
      .where(eq(epics.id, required.epicId))
      .get();
    if (!epic) {
      throw new NotFoundError('Epic', required.epicId);
    }
    if (epic.parentId !== required.parentEpicIdSnapshot) {
      throw new ValidationError('Managed subtask parent Epic proof does not match current state.', {
        reason: MANAGED_PROJECTION_SOURCE_CHANGED,
      });
    }
    const parentLink = this.db
      .select()
      .from(externalTaskLinks)
      .where(eq(externalTaskLinks.id, required.parentSourceLinkIdSnapshot))
      .get();
    if (
      !parentLink ||
      parentLink.epicId !== required.parentEpicIdSnapshot ||
      parentLink.provider !== data.provider ||
      parentLink.remoteScopeKey !== required.remoteScopeKey ||
      parentLink.remoteTaskId !== required.parentRemoteTaskId ||
      (parentLink.sourceSnapshot as Record<string, unknown>).workAreaId !==
        required.workAreaRemoteId
    ) {
      throw new ValidationError(
        'Managed subtask parent source proof does not match the stored link.',
        { reason: MANAGED_PROJECTION_SOURCE_CHANGED },
      );
    }
    // An epic with its own ordinary link is never projected; checked here too
    // so a link committed after the caller's read still wins.
    const ownLinks = this.db
      .select({ sourceSnapshot: externalTaskLinks.sourceSnapshot })
      .from(externalTaskLinks)
      .where(eq(externalTaskLinks.epicId, required.epicId))
      .all() as Array<{ sourceSnapshot: Record<string, unknown> }>;
    if (ownLinks.some(isOrdinaryExternalTaskLink)) {
      throw new ValidationError('Managed subtask Epic has its own external task link.', {
        reason: MANAGED_PROJECTION_SOURCE_CHANGED,
      });
    }
    const connection = this.db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, required.connectionIdSnapshot))
      .get();
    if (
      !connection ||
      connection.projectId !== epic.projectId ||
      connection.provider !== data.provider ||
      connection.generation !== data.connectionGeneration ||
      connection.syncSettingRevision !== data.syncSettingRevision ||
      !connection.subtaskSyncEnabled
    ) {
      throw new ValidationError('Managed subtask connection fence does not match current state.');
    }
    return {
      ...required,
      provider: data.provider,
      connectionGeneration: data.connectionGeneration,
      syncSettingRevision: data.syncSettingRevision,
      desiredVersion: data.desiredVersion,
    };
  }

  private normalizeUpdate(
    data: UpdateExternalManagedSubtaskLink,
    state?: ManagedSubtaskState,
  ): UpdateExternalManagedSubtaskLink & Partial<ManagedSubtaskState> {
    const update = {
      connectionIdSnapshot: data.connectionIdSnapshot,
      connectionGeneration: data.connectionGeneration,
      syncSettingRevision: data.syncSettingRevision,
      remoteTaskId: data.remoteTaskId,
      remoteKey: data.remoteKey,
      desiredVersion: data.desiredVersion,
      confirmedVersion: data.confirmedVersion,
      desiredFingerprint: data.desiredFingerprint,
      confirmedFingerprint: data.confirmedFingerprint,
      ...state,
    };
    for (const key of [
      'connectionIdSnapshot',
      'remoteTaskId',
      'remoteKey',
      'desiredFingerprint',
      'confirmedFingerprint',
      'safeErrorCode',
    ] as const) {
      if (typeof update[key] === 'string') {
        const value = update[key].trim();
        if (!value) {
          throw new ValidationError(`Managed subtask ${key} cannot be empty.`);
        }
        update[key] = value;
      }
    }
    if (
      typeof update.safeErrorCode === 'string' &&
      !/^[a-z0-9_]{1,128}$/.test(update.safeErrorCode)
    ) {
      throw new ValidationError('Managed subtask safeErrorCode must be a bounded error code.');
    }
    return update;
  }

  private assertExactOwnershipProof(
    managed: ExternalManagedSubtaskLink,
    sourceSnapshot: Record<string, unknown>,
  ): void {
    if (
      sourceSnapshot.ownershipToken !== managed.ownershipToken ||
      sourceSnapshot.parentRemoteTaskId !== managed.parentRemoteTaskId ||
      sourceSnapshot.workAreaRemoteId !== managed.workAreaRemoteId
    ) {
      throw new ConflictError('Remote subtask ownership proof does not match managed state.', {
        managedLinkId: managed.id,
        reason: 'ownership_mismatch',
      });
    }
  }
}
