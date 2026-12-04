import { randomUUID } from 'node:crypto';
import { desc, eq, type SQL } from 'drizzle-orm';
import { terminalWatchers } from '../../db/schema';
import type { WatcherStorage } from '../../interfaces/storage.interface';
import type { CreateWatcher, UpdateWatcher, Watcher } from '../../models/domain.models';
import { NotFoundError } from '../../../../common/errors/error-types';
import { createLogger } from '../../../../common/logging/logger';
import { BaseStorageDelegate, type StorageDelegateContext } from './base-storage.delegate';

const logger = createLogger('WatcherStorageDelegate');

export class WatcherStorageDelegate extends BaseStorageDelegate implements WatcherStorage {
  constructor(context: StorageDelegateContext) {
    super(context);
  }

  async listWatchers(projectId: string): Promise<Watcher[]> {
    return this.listWatchersWhere(eq(terminalWatchers.projectId, projectId)).map((watcher) =>
      this.convertLegacyIdleWatcher(watcher, true),
    );
  }

  listWatchersSync(projectId: string): Watcher[] {
    return this.listWatchersWhere(eq(terminalWatchers.projectId, projectId)).map((watcher) =>
      this.convertLegacyIdleWatcher(watcher, false),
    );
  }

  private listWatchersWhere(where: SQL): Watcher[] {
    return this.db
      .select()
      .from(terminalWatchers)
      .where(where)
      .orderBy(desc(terminalWatchers.createdAt))
      .all()
      .map((row) => this.mapWatcher(row));
  }

  async getWatcher(id: string): Promise<Watcher | null> {
    const watcher = this.readWatcher(id);
    return watcher ? this.convertLegacyIdleWatcher(watcher, true) : null;
  }

  getWatcherSync(id: string): Watcher | null {
    const watcher = this.readWatcher(id);
    return watcher ? this.convertLegacyIdleWatcher(watcher, false) : null;
  }

  private readWatcher(id: string): Watcher | null {
    const row = this.db.select().from(terminalWatchers).where(eq(terminalWatchers.id, id)).get();
    return row ? this.mapWatcher(row) : null;
  }

  private mapWatcher(row: typeof terminalWatchers.$inferSelect): Watcher {
    return { ...row, condition: row.condition as Watcher['condition'] } as Watcher;
  }

  async createWatcher(data: CreateWatcher): Promise<Watcher> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.createWatcherInTransaction(data));
  }

  createWatcherInTransaction(data: CreateWatcher): Watcher {
    this.txRunner.assertActiveOwnership();
    const now = new Date().toISOString();

    const watcher: Watcher = {
      id: randomUUID(),
      ...data,
      createdAt: now,
      updatedAt: now,
    };

    this.db
      .insert(terminalWatchers)
      .values({
        id: watcher.id,
        projectId: watcher.projectId,
        name: watcher.name,
        description: watcher.description,
        enabled: watcher.enabled,
        scope: watcher.scope,
        scopeFilterId: watcher.scopeFilterId,
        pollIntervalMs: watcher.pollIntervalMs,
        viewportLines: watcher.viewportLines,
        idleAfterSeconds: watcher.idleAfterSeconds,
        condition: watcher.condition,
        cooldownMs: watcher.cooldownMs,
        cooldownMode: watcher.cooldownMode,
        eventName: watcher.eventName,
        createdAt: watcher.createdAt,
        updatedAt: watcher.updatedAt,
      })
      .run();

    return watcher;
  }

  async updateWatcher(id: string, data: UpdateWatcher): Promise<Watcher> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.updateWatcherInTransaction(id, data));
  }

  updateWatcherInTransaction(id: string, data: UpdateWatcher): Watcher {
    this.txRunner.assertActiveOwnership();
    const now = new Date().toISOString();
    const existing = this.readWatcher(id);
    if (!existing) {
      throw new NotFoundError('Watcher', id);
    }
    this.convertLegacyIdleWatcher(existing, true);

    const updated = this.db
      .update(terminalWatchers)
      .set({ ...data, updatedAt: now })
      .where(eq(terminalWatchers.id, id))
      .returning()
      .get();
    if (!updated) {
      throw new NotFoundError('Watcher', id);
    }
    return this.convertLegacyIdleWatcher(this.mapWatcher(updated), true);
  }

  async deleteWatcher(id: string): Promise<void> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.deleteWatcherInTransaction(id));
  }

  deleteWatcherInTransaction(id: string): void {
    this.txRunner.assertActiveOwnership();
    this.db.delete(terminalWatchers).where(eq(terminalWatchers.id, id)).run();
  }

  async listEnabledWatchers(): Promise<Watcher[]> {
    return this.listWatchersWhere(eq(terminalWatchers.enabled, true)).map((watcher) =>
      this.convertLegacyIdleWatcher(watcher, true),
    );
  }

  private convertLegacyIdleWatcher(watcher: Watcher, persist: boolean): Watcher {
    const rawCondition = watcher.condition as unknown as {
      type?: string;
      pattern?: string;
      flags?: string;
    };
    if (rawCondition?.type !== 'idle') {
      return watcher;
    }

    const parsedIdleAfterSeconds = Number.parseInt(rawCondition.pattern ?? '', 10);
    const idleAfterSeconds =
      Number.isFinite(parsedIdleAfterSeconds) && parsedIdleAfterSeconds > 0
        ? parsedIdleAfterSeconds
        : 0;
    const convertedCondition: Watcher['condition'] = { type: 'regex', pattern: '.*' };
    const convertedWatcher: Watcher = {
      ...watcher,
      idleAfterSeconds,
      condition: convertedCondition,
    };

    if (!persist) return convertedWatcher;

    logger.warn(
      {
        watcherId: watcher.id,
        projectId: watcher.projectId,
        legacyCondition: rawCondition,
        idleAfterSeconds,
      },
      'Converted legacy idle watcher condition to idleAfterSeconds',
    );

    try {
      this.db
        .update(terminalWatchers)
        .set({
          idleAfterSeconds,
          condition: convertedCondition,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(terminalWatchers.id, watcher.id))
        .run();
    } catch (error) {
      logger.warn(
        { watcherId: watcher.id, error: String(error) },
        'Failed to persist converted legacy idle watcher',
      );
    }

    return convertedWatcher;
  }
}
