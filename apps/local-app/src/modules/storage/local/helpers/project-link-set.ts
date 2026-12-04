import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  isOrdinaryExternalTaskLink,
  type ExternalEstimateLogIdentity,
  type ExternalTaskLink,
  type ExternalTaskLinkInput,
} from '../../models/domain.models';
import { externalImportIdempotencyKey } from './external-import-key';

type EpicRef = Pick<ExternalTaskLink, 'epicId' | 'projectId'>;
export type LinkRef = EpicRef & Pick<ExternalTaskLink, 'id'>;
type StoredLink = Omit<ExternalTaskLink, 'sourceSnapshot'> & { sourceSnapshot: string };

interface Projection {
  id: string;
  epicId: string;
  parentEpicId: string;
  connectionId: string;
  provider: ExternalTaskLink['provider'];
  remoteScopeKey: string;
  remoteTaskId: string | null;
}

interface ProjectionRelease {
  projection: Projection;
  recognitionLinks: StoredLink[];
}

export interface LinkSetChanges {
  releasedManagedLinkIds: string[];
  removedLinks: ExternalTaskLink[];
  changedEpicIds: string[];
}

type RefusalCode =
  | 'EPIC_ALREADY_LINKED'
  | 'EPIC_NOT_LINKED'
  | 'EXTERNAL_TASK_ALREADY_LINKED'
  | 'EXTERNAL_TASK_ESTIMATE_PENDING'
  | 'EXTERNAL_TASK_LINK_MANAGED'
  | 'EXTERNAL_TASK_LINK_STALE';

export class ProjectLinkSetRefusal extends Error {
  constructor(
    readonly code: RefusalCode,
    message: string,
    readonly details: Record<string, string>,
  ) {
    super(message);
    this.name = 'ProjectLinkSetRefusal';
  }
}

const LINK_COLUMNS = `id, epic_id AS epicId, project_id AS projectId,
  connection_id AS connectionId, provider, remote_scope_key AS remoteScopeKey,
  remote_task_id AS remoteTaskId, source_snapshot AS sourceSnapshot,
  created_at AS createdAt, updated_at AS updatedAt`;

function readLink(row: StoredLink): ExternalTaskLink {
  return { ...row, sourceSnapshot: JSON.parse(row.sourceSnapshot) as Record<string, unknown> };
}

function noChanges(): LinkSetChanges {
  return { releasedManagedLinkIds: [], removedLinks: [], changedEpicIds: [] };
}

function includeRemovedLink(changes: LinkSetChanges, link: ExternalTaskLink): LinkSetChanges {
  return {
    releasedManagedLinkIds: changes.releasedManagedLinkIds,
    removedLinks: [link, ...changes.removedLinks],
    changedEpicIds: [...new Set([link.epicId, ...changes.changedEpicIds])],
  };
}

/** Link mutations and their projections share the caller's SQLite transaction. */
export class ProjectLinkSet {
  private readonly statements = new Map<string, Database.Statement>();

  constructor(private readonly db: Database.Database) {}

  /** Compiles each SQL text once per database handle, as the replica apply run does. */
  private prepare<P extends unknown[] = unknown[], R = unknown>(
    sql: string,
  ): Database.Statement<P, R> {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement as Database.Statement<P, R>;
  }

  set(
    epic: EpicRef,
    input: Omit<ExternalTaskLinkInput, 'connectionGeneration'>,
  ): LinkSetChanges & { link: ExternalTaskLink; rebound?: true } {
    const ordinary = this.findEpicLink(epic.epicId, null);
    const released = this.releaseByChildEpic(epic);
    const now = new Date().toISOString();

    if (ordinary) {
      const sameTask =
        ordinary.provider === input.provider &&
        ordinary.remoteScopeKey === input.remoteScopeKey &&
        ordinary.remoteTaskId === input.remoteTaskId;
      const rebound = sameTask && this.rebindDetachedLink(ordinary, input.connectionId, now).link;
      if (!rebound) {
        throw new ProjectLinkSetRefusal(
          'EPIC_ALREADY_LINKED',
          'This epic is already linked to an external task; unlink it first.',
          { epicId: epic.epicId, linkId: ordinary.id },
        );
      }
      this.assertNoPendingEstimate(released.removedLinks);
      return { ...released, link: rebound, rebound: true, changedEpicIds: [epic.epicId] };
    }

    const taken = this.findTaskLink({ ...input, projectId: epic.projectId });
    if (taken) {
      throw new ProjectLinkSetRefusal(
        'EXTERNAL_TASK_ALREADY_LINKED',
        'The external task is already linked to an epic in this project.',
        { epicId: taken.epicId, linkId: taken.id },
      );
    }

    const link: ExternalTaskLink = {
      ...input,
      ...epic,
      id: randomUUID(),
      createdAt: now,
      updatedAt: now,
    };
    this.prepare(
      `INSERT INTO external_task_links
          (id, epic_id, project_id, connection_id, provider, remote_scope_key, remote_task_id,
           source_snapshot, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      link.id,
      link.epicId,
      link.projectId,
      link.connectionId,
      link.provider,
      link.remoteScopeKey,
      link.remoteTaskId,
      JSON.stringify(link.sourceSnapshot),
      link.createdAt,
      link.updatedAt,
    );
    // Linking an epic to its own managed subtask keeps that task linked.
    this.assertNoPendingEstimate(released.removedLinks);
    return { ...released, link, changedEpicIds: [epic.epicId] };
  }

  unlink(epicId: string, linkId: string | null): LinkSetChanges & { link: ExternalTaskLink } {
    const link = this.findEpicLink(epicId, linkId || null);
    if (!link) {
      if (linkId) {
        throw new ProjectLinkSetRefusal(
          'EXTERNAL_TASK_LINK_STALE',
          'This epic is no longer linked to that task; refresh and try again.',
          { epicId, linkId },
        );
      }
      throw new ProjectLinkSetRefusal(
        'EPIC_NOT_LINKED',
        'This epic is not linked to an external task.',
        { epicId },
      );
    }
    this.requireOrdinaryLink(link);

    const changes = this.releaseLink(link);
    this.prepare(
      `UPDATE epics SET data = json_remove(data, '$.idempotencyKey'), updated_at = ?
         WHERE id = ? AND project_id = ? AND json_extract(data, '$.idempotencyKey') = ?`,
    ).run(
      new Date().toISOString(),
      epicId,
      link.projectId,
      externalImportIdempotencyKey(link.provider, link.remoteScopeKey, link.remoteTaskId),
    );
    this.assertNoPendingEstimate(changes.removedLinks);
    return { ...changes, link };
  }

  previewRelease(epicId: string, linkId: string): LinkSetChanges {
    const link = this.findEpicLink(epicId, linkId);
    if (!link) return noChanges();
    this.requireOrdinaryLink(link);

    const changes = includeRemovedLink(
      this.describeReleases(this.findChildProjections(link)),
      link,
    );
    const alsoRemoved = new Set(changes.removedLinks.map(({ id }) => id));
    this.assertNoPendingEstimate(changes.removedLinks, alsoRemoved);
    return changes;
  }

  releaseByChildEpic(epic: EpicRef): LinkSetChanges {
    return this.releaseProjections(
      this.findOwnedProjections(epic.projectId, 'epic_id_snapshot = ?', epic.epicId),
    );
  }

  releaseByParentLink(link: LinkRef): LinkSetChanges {
    return this.releaseProjections(this.findChildProjections(link));
  }

  /** Applies a release already committed by the owner, whose import key travels with the epic. */
  releaseLink(link: LinkRef): LinkSetChanges {
    const released = this.releaseByParentLink(link);
    const removed = this.deleteLinkRow(link);
    return removed ? includeRemovedLink(released, readLink(removed)) : released;
  }

  releaseProjection(projectId: string, projectionId: string): LinkSetChanges {
    return this.releaseProjections(this.findOwnedProjections(projectId, 'id = ?', projectionId));
  }

  releaseRecognitionLink(link: LinkRef, projectionId: string): LinkSetChanges {
    // A recognition link can outlive its projection and still occupy the task identity.
    const projection = this.prepare(
      'SELECT 1 FROM external_managed_subtask_links WHERE id = ?',
    ).get(projectionId);
    return projection
      ? this.releaseProjection(link.projectId, projectionId)
      : this.deleteLink(link);
  }

  deleteLink(link: LinkRef): LinkSetChanges {
    const removed = this.deleteLinkRow(link);
    return removed ? includeRemovedLink(noChanges(), readLink(removed)) : noChanges();
  }

  rebindDetachedLink(
    link: LinkRef & Pick<ExternalTaskLink, 'provider'>,
    connectionId: string,
    updatedAt?: string,
  ): LinkSetChanges & { link: ExternalTaskLink | null } {
    if (!this.resolveIncomingConnection(link.projectId, link.provider, connectionId)) {
      return { ...noChanges(), link: null };
    }
    const rebound = this.prepare<unknown[], StoredLink>(
      `UPDATE external_task_links AS link
         SET connection_id = ?, updated_at = COALESCE(?, updated_at)
         WHERE id = ? AND project_id = ? AND epic_id = ? AND provider = ?
           AND NOT EXISTS (SELECT 1 FROM integration_connections WHERE id = link.connection_id)
         RETURNING ${LINK_COLUMNS}`,
    ).get(connectionId, updatedAt ?? null, link.id, link.projectId, link.epicId, link.provider);
    return {
      ...noChanges(),
      link: rebound ? readLink(rebound) : null,
      changedEpicIds: rebound ? [link.epicId] : [],
    };
  }

  resolveIncomingConnection(
    projectId: string,
    provider: ExternalTaskLink['provider'],
    connectionId: string | null,
  ): string | null {
    if (!connectionId) return null;
    return this.prepare(
      'SELECT 1 FROM integration_connections WHERE id = ? AND project_id = ? AND provider = ?',
    ).get(connectionId, projectId, provider)
      ? connectionId
      : null;
  }

  private findEpicLink(epicId: string, linkId: string | null): ExternalTaskLink | undefined {
    const selection =
      linkId !== null
        ? 'AND id = ?'
        : "AND json_extract(source_snapshot, '$.managedProjectionId') IS NULL";
    const row = this.prepare<unknown[], StoredLink>(
      `SELECT ${LINK_COLUMNS} FROM external_task_links
         WHERE epic_id = ? AND project_id = (SELECT project_id FROM epics WHERE id = ?) ${selection}
         ORDER BY created_at, id LIMIT 1`,
    ).get(epicId, epicId, ...(linkId !== null ? [linkId] : []));
    return row ? readLink(row) : undefined;
  }

  private findTaskLink(task: ExternalEstimateLogIdentity): LinkRef | undefined {
    return this.prepare<unknown[], LinkRef>(
      `SELECT id, epic_id AS epicId, project_id AS projectId FROM external_task_links
         WHERE project_id = ? AND provider = ? AND remote_scope_key = ? AND remote_task_id = ?`,
    ).get(task.projectId, task.provider, task.remoteScopeKey, task.remoteTaskId);
  }

  private requireOrdinaryLink(link: ExternalTaskLink): void {
    if (!isOrdinaryExternalTaskLink(link)) {
      throw new ProjectLinkSetRefusal(
        'EXTERNAL_TASK_LINK_MANAGED',
        'This link belongs to a managed subtask; managed sync removes it.',
        { epicId: link.epicId, linkId: link.id },
      );
    }
  }

  private assertNoPendingEstimate(
    removedLinks: readonly ExternalTaskLink[],
    alsoRemoved?: ReadonlySet<string>,
  ): void {
    for (const removed of removedLinks) {
      const remaining = this.findTaskLink(removed);
      if (remaining && !alsoRemoved?.has(remaining.id)) continue;

      const pending = this.prepare<unknown[], { operationId: string }>(
        `SELECT pending_operation_id AS operationId FROM external_estimate_log_states
           WHERE project_id = ? AND provider = ? AND remote_scope_key = ? AND remote_task_id = ?
             AND pending_operation_id IS NOT NULL`,
      ).get(removed.projectId, removed.provider, removed.remoteScopeKey, removed.remoteTaskId);
      if (pending?.operationId) {
        const { remoteKey } = removed.sourceSnapshot;
        const key = typeof remoteKey === 'string' && remoteKey ? remoteKey : removed.remoteTaskId;
        throw new ProjectLinkSetRefusal(
          'EXTERNAL_TASK_ESTIMATE_PENDING',
          `Task ${key} has a pending time estimate. Verify or resolve it on its epic first, then change the link.`,
          { epicId: removed.epicId, remoteKey: key, operationId: pending.operationId },
        );
      }
    }
  }

  private findChildProjections(link: LinkRef): ProjectionRelease[] {
    return this.findOwnedProjections(
      link.projectId,
      'parent_source_link_id_snapshot = ? AND parent_epic_id_snapshot = ?',
      link.id,
      link.epicId,
    );
  }

  private findOwnedProjections(
    projectId: string,
    condition: string,
    ...params: string[]
  ): ProjectionRelease[] {
    const projections = this.prepare<unknown[], Projection>(
      `SELECT id, epic_id_snapshot AS epicId, parent_epic_id_snapshot AS parentEpicId,
                connection_id_snapshot AS connectionId, provider, remote_scope_key AS remoteScopeKey,
                remote_task_id AS remoteTaskId
         FROM external_managed_subtask_links WHERE ${condition} ORDER BY id`,
    ).all(...params);
    const epicOwner = this.prepare<[string], { projectId: string }>(
      'SELECT project_id AS projectId FROM epics WHERE id = ?',
    );
    const connectionOwner = this.prepare<[string], { projectId: string | null }>(
      'SELECT project_id AS projectId FROM integration_connections WHERE id = ?',
    );
    const recognition = this.prepare<unknown[], StoredLink>(
      `SELECT ${LINK_COLUMNS} FROM external_task_links
       WHERE epic_id = ? AND provider = ? AND remote_scope_key = ? AND remote_task_id = ?
         AND json_extract(source_snapshot, '$.managedProjectionId') IS NOT NULL`,
    );
    const releases: ProjectionRelease[] = [];
    for (const projection of projections) {
      // A foreign recognition link is ownership evidence, even though it could never be deleted here.
      const recognitionLinks = projection.remoteTaskId
        ? recognition.all(
            projection.epicId,
            projection.provider,
            projection.remoteScopeKey,
            projection.remoteTaskId,
          )
        : [];
      const owners = [
        epicOwner.get(projection.epicId),
        epicOwner.get(projection.parentEpicId),
        connectionOwner.get(projection.connectionId),
        ...recognitionLinks,
      ];
      if (
        owners.some(Boolean) &&
        owners.every((owner) => !owner || owner.projectId === projectId)
      ) {
        releases.push({ projection, recognitionLinks });
      }
    }
    return releases;
  }

  private describeReleases(releases: ProjectionRelease[]): LinkSetChanges {
    return {
      releasedManagedLinkIds: releases.map(({ projection }) => projection.id),
      removedLinks: releases.flatMap(({ recognitionLinks }) => recognitionLinks.map(readLink)),
      changedEpicIds: [...new Set(releases.map(({ projection }) => projection.epicId))],
    };
  }

  private releaseProjections(releases: ProjectionRelease[]): LinkSetChanges {
    const changes = this.describeReleases(releases);
    const removeProjection = this.prepare(
      'DELETE FROM external_managed_subtask_links WHERE id = ?',
    );
    for (const link of changes.removedLinks) this.deleteLinkRow(link);
    for (const id of changes.releasedManagedLinkIds) removeProjection.run(id);
    return changes;
  }

  private deleteLinkRow(link: LinkRef): StoredLink | undefined {
    return this.prepare<unknown[], StoredLink>(
      `DELETE FROM external_task_links WHERE id = ? AND project_id = ? AND epic_id = ?
         RETURNING ${LINK_COLUMNS}`,
    ).get(link.id, link.projectId, link.epicId);
  }
}
