import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  STORAGE_SERVICE,
  type TransactionalStorage,
  type WatcherStorage,
} from '../../storage/interfaces/storage.interface';
import type { Watcher, CreateWatcher, UpdateWatcher } from '../../storage/models/domain.models';
import { WatcherRunnerService } from './watcher-runner.service';
import { createLogger } from '../../../common/logging/logger';
import { NotFoundError } from '../../../common/errors/error-types';
import { TransactionRunner } from '../../storage/db/transaction-runner';

/**
 * Result of testing a watcher against current viewport.
 */
export interface TestWatcherResult {
  /** The watcher configuration */
  watcher: Watcher;
  /** Sessions that were checked */
  sessionsChecked: number;
  /** Results per session */
  results: Array<{
    sessionId: string;
    agentId: string | null;
    tmuxSessionId: string | null;
    viewport: string | null;
    viewportHash: string | null;
    conditionMatched: boolean;
  }>;
}

/**
 * WatchersService - Business logic for watcher CRUD operations.
 * Coordinates storage operations with runtime watcher management.
 */
@Injectable()
export class WatchersService {
  private readonly logger = createLogger('WatchersService');

  constructor(
    @Inject(STORAGE_SERVICE)
    private readonly storage: WatcherStorage &
      Pick<
        TransactionalStorage,
        | 'createWatcherInTransaction'
        | 'updateWatcherInTransaction'
        | 'deleteWatcherInTransaction'
        | 'getWatcherSync'
      >,
    private readonly watcherRunner: WatcherRunnerService,
    private readonly txRunner: TransactionRunner,
  ) {}

  /**
   * List all watchers for a project.
   */
  async listWatchers(projectId: string): Promise<Watcher[]> {
    this.logger.debug({ projectId }, 'Listing watchers');
    return this.storage.listWatchers(projectId);
  }

  /**
   * Get a watcher by ID.
   * @throws NotFoundException if watcher not found
   */
  async getWatcher(id: string): Promise<Watcher> {
    this.logger.debug({ id }, 'Getting watcher');
    const watcher = await this.storage.getWatcher(id);
    if (!watcher) {
      throw new NotFoundException(`Watcher not found: ${id}`);
    }
    return watcher;
  }

  /**
   * Create a new watcher.
   * If enabled, starts the watcher immediately.
   */
  async createWatcher(data: CreateWatcher): Promise<Watcher> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.createWatcherInTransaction(data));
  }

  createWatcherInTransaction(
    data: CreateWatcher,
    onRunnerFailure?: (error: unknown) => void,
  ): Watcher {
    this.logger.debug({ name: data.name, projectId: data.projectId }, 'Creating watcher');
    const watcher = this.storage.createWatcherInTransaction(data);
    this.syncRunnerAfterCommit(watcher.id, onRunnerFailure);
    return watcher;
  }

  /**
   * Update an existing watcher.
   * Restarts the watcher if it was running or if enabled status changed.
   */
  async updateWatcher(id: string, data: UpdateWatcher): Promise<Watcher> {
    this.logger.debug({ id }, 'Updating watcher');
    return this.txRunner.runImmediateQueuedOrJoin(() => {
      try {
        const updated = this.storage.updateWatcherInTransaction(id, data);
        this.syncRunnerAfterCommit(id);
        return updated;
      } catch (error) {
        if (error instanceof NotFoundError) {
          throw new NotFoundException(`Watcher not found: ${id}`);
        }
        throw error;
      }
    });
  }

  /**
   * Delete a watcher.
   * Stops the runner after the deletion commits.
   */
  async deleteWatcher(id: string): Promise<void> {
    return this.txRunner.runImmediateQueuedOrJoin(() => this.deleteWatcherInTransaction(id));
  }

  deleteWatcherInTransaction(id: string, onRunnerFailure?: (error: unknown) => void): void {
    this.logger.debug({ id }, 'Deleting watcher');
    this.storage.deleteWatcherInTransaction(id);
    this.syncRunnerAfterCommit(id, onRunnerFailure);
  }

  private syncRunnerAfterCommit(id: string, onFailure?: (error: unknown) => void): void {
    this.txRunner.afterCommit(() => {
      try {
        // A compound write can change this watcher again before commit.
        const watcher = this.storage.getWatcherSync(id);
        if (watcher?.enabled) {
          this.watcherRunner.startWatcherSync(watcher);
        } else if (this.watcherRunner.isWatcherRunning(id)) {
          this.watcherRunner.stopWatcherSync(id);
        }
      } catch (error) {
        if (!onFailure) throw error;
        onFailure(error);
      }
      return undefined;
    });
  }

  /**
   * Toggle watcher enabled status.
   * Convenience method that delegates to updateWatcher.
   */
  async toggleWatcher(id: string, enabled: boolean): Promise<Watcher> {
    this.logger.debug({ id, enabled }, 'Toggling watcher');
    return this.updateWatcher(id, { enabled });
  }

  /**
   * List all enabled watchers across all projects.
   * Used by runtime initialization.
   */
  async listEnabledWatchers(): Promise<Watcher[]> {
    this.logger.debug('Listing all enabled watchers');
    return this.storage.listEnabledWatchers();
  }

  /**
   * Test a watcher against current terminal viewports.
   * Returns viewport preview and condition match status without triggering events.
   */
  async testWatcher(id: string): Promise<TestWatcherResult> {
    this.logger.debug({ id }, 'Testing watcher');

    const watcher = await this.getWatcher(id);
    const results = await this.watcherRunner.testWatcher(watcher);

    return {
      watcher,
      sessionsChecked: results.length,
      results,
    };
  }
}
