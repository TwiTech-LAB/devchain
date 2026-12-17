import { randomUUID } from 'node:crypto';
import { and, asc, count, eq, inArray, max, sql } from 'drizzle-orm';
import { epics, statuses } from '../../db/schema';
import type {
  StatusStorage,
  ListOptions,
  ListResult,
  ProjectStatusProgress,
  ProjectStatusSummary,
} from '../../interfaces/storage.interface';
import type { CreateStatus, Status, UpdateStatus } from '../../models/domain.models';
import { NotFoundError } from '../../../../common/errors/error-types';
import { BaseStorageDelegate, type StorageDelegateContext } from './base-storage.delegate';

const statusSummary = {
  id: statuses.id,
  label: statuses.label,
  position: statuses.position,
  hidden: statuses.mcpHidden,
};

export class StatusStorageDelegate extends BaseStorageDelegate implements StatusStorage {
  constructor(context: StorageDelegateContext) {
    super(context);
  }

  async createStatus(data: CreateStatus): Promise<Status> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.createStatusInTransaction(data));
  }

  createStatusInTransaction(data: CreateStatus): Status {
    this.txRunner.assertActiveOwnership();
    const now = new Date().toISOString();

    const status: Status = {
      id: randomUUID(),
      ...data,
      mcpHidden: data.mcpHidden ?? false,
      createdAt: now,
      updatedAt: now,
    };

    this.db
      .insert(statuses)
      .values({
        id: status.id,
        projectId: status.projectId,
        label: status.label,
        color: status.color,
        position: status.position,
        mcpHidden: status.mcpHidden,
        createdAt: status.createdAt,
        updatedAt: status.updatedAt,
      })
      .run();

    return status;
  }

  async getStatus(id: string): Promise<Status> {
    return this.getStatusSync(id);
  }

  getStatusSync(id: string): Status {
    const row = this.db.select().from(statuses).where(eq(statuses.id, id)).limit(1).get();
    if (!row) {
      throw new NotFoundError('Status', id);
    }
    return row;
  }

  async listStatuses(projectId: string, options: ListOptions = {}): Promise<ListResult<Status>> {
    return this.listStatusesSync(projectId, options);
  }

  listStatusesSync(projectId: string, options: ListOptions = {}): ListResult<Status> {
    const limit = options.limit || 100;
    const offset = options.offset || 0;

    const items = this.db
      .select()
      .from(statuses)
      .where(eq(statuses.projectId, projectId))
      .orderBy(asc(statuses.position))
      .limit(limit)
      .offset(offset)
      .all();

    const totalResult = this.db
      .select({ count: sql<number>`count(*)` })
      .from(statuses)
      .where(eq(statuses.projectId, projectId))
      .get();

    const total = Number(totalResult?.count ?? 0);

    return {
      items,
      total,
      limit,
      offset,
    };
  }

  async listProjectStatusSummaries(projectId: string): Promise<ProjectStatusSummary[]> {
    return this.db
      .select(statusSummary)
      .from(statuses)
      .where(eq(statuses.projectId, projectId))
      .orderBy(asc(statuses.position))
      .all();
  }

  async listProjectStatusProgress(projectIds: string[]): Promise<ProjectStatusProgress[]> {
    if (projectIds.length === 0) return [];

    const counts = this.db
      .select({
        projectId: epics.projectId,
        statusId: epics.statusId,
        topLevel: sql<number>`count(*) - count(${epics.parentId})`.as('top_level'),
        subEpics: count(epics.parentId).as('sub_epics'),
        latestEpicUpdateAt: max(epics.updatedAt).as('latest_epic_update_at'),
      })
      .from(epics)
      .where(inArray(epics.projectId, projectIds))
      .groupBy(epics.projectId, epics.statusId)
      .as('counts');

    return this.db
      .select({
        ...statusSummary,
        projectId: statuses.projectId,
        topLevel: sql<number>`coalesce(${counts.topLevel}, 0)`,
        subEpics: sql<number>`coalesce(${counts.subEpics}, 0)`,
        latestEpicUpdateAt: counts.latestEpicUpdateAt,
      })
      .from(statuses)
      .leftJoin(
        counts,
        and(eq(counts.statusId, statuses.id), eq(counts.projectId, statuses.projectId)),
      )
      .where(inArray(statuses.projectId, projectIds))
      .orderBy(asc(statuses.projectId), asc(statuses.position))
      .all();
  }

  async findStatusByName(projectId: string, name: string): Promise<Status | null> {
    const normalized = name.trim().toLowerCase();
    if (!normalized) {
      return null;
    }

    const { statuses } = await import('../../db/schema');
    const { and, eq, sql } = await import('drizzle-orm');

    const result = await this.db
      .select()
      .from(statuses)
      .where(and(eq(statuses.projectId, projectId), sql`lower(${statuses.label}) = ${normalized}`))
      .limit(1);

    return result[0] ? (result[0] as Status) : null;
  }

  async updateStatus(id: string, data: UpdateStatus): Promise<Status> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.updateStatusInTransaction(id, data));
  }

  updateStatusInTransaction(id: string, data: UpdateStatus): Status {
    this.txRunner.assertActiveOwnership();
    const now = new Date().toISOString();

    this.db
      .update(statuses)
      .set({ ...data, updatedAt: now })
      .where(eq(statuses.id, id))
      .run();

    return this.getStatusSync(id);
  }

  async deleteStatus(id: string): Promise<void> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.deleteStatusInTransaction(id));
  }

  deleteStatusInTransaction(id: string): void {
    this.txRunner.assertActiveOwnership();
    this.db.delete(statuses).where(eq(statuses.id, id)).run();
  }
}
