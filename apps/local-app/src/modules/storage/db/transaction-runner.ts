import { operatorExecution } from '../../../common/http/operator-request';
import type Database from 'better-sqlite3';
import { AsyncLocalStorage } from 'node:async_hooks';
import { types } from 'node:util';
import { createLogger } from '../../../common/logging/logger';
import { reserveTransactionAdmission } from './transaction-admission';

const logger = createLogger('TransactionRunner');

interface TransactionOwnerToken {
  afterCommit: Array<() => undefined>;
}
export type SynchronousTransactionResult<T> = T &
  ([Extract<T, PromiseLike<unknown>>] extends [never] ? unknown : never);
export type SynchronousTransactionCallback<T> = () => SynchronousTransactionResult<T>;
type SynchronousEntryPoint =
  | 'runImmediate'
  | 'runImmediateQueued'
  | 'runImmediateQueuedOrJoin'
  | 'runInSavepoint';

const activeOwnerTokens = new WeakMap<Database.Database, TransactionOwnerToken>();
const transactionOwners = new AsyncLocalStorage<
  ReadonlyMap<Database.Database, TransactionOwnerToken>
>();
let savepointCounter = 0;

/**
 * WAL-safe transaction runner using BEGIN IMMEDIATE.
 *
 * Queued entry points share FIFO admission for the same raw client.
 * runImmediate does not use that queue.
 * All entry points roll back a failed transaction without masking the original error.
 *
 * Usage:
 *   const runner = new TransactionRunner(rawClient);
 *   const result = runner.runImmediate(() => {
 *     // Drizzle or raw operations here
 *     return value;
 *   });
 */
export class TransactionRunner {
  constructor(private readonly rawClient: Database.Database) {}

  runImmediate<T>(fn: SynchronousTransactionCallback<T>): T {
    return this.runInImmediateTransaction(fn, 'runImmediate');
  }

  /** Publish committed state synchronously before the next queued transaction can start. */
  async runImmediateQueued<T>(
    fn: SynchronousTransactionCallback<T>,
    afterCommit?: (result: T) => undefined,
  ): Promise<T> {
    return this.runQueuedSynchronous(fn, 'runImmediateQueued', afterCommit);
  }

  async runImmediateQueuedOrJoin<T>(fn: SynchronousTransactionCallback<T>): Promise<T> {
    const owner = this.getActiveOwner();
    if (owner) {
      return this.runJoinedSynchronous(owner, fn, 'runImmediateQueuedOrJoin');
    }

    return this.runQueuedSynchronous(fn, 'runImmediateQueuedOrJoin');
  }

  private reserveAdmission(): {
    previous: Promise<void>;
    release: () => void;
    owners: ReadonlyMap<Database.Database, TransactionOwnerToken>;
    ownerToken: TransactionOwnerToken;
  } {
    const activeOwners = transactionOwners.getStore();
    if (this.hasActiveOwnership()) {
      throw new Error(
        'Nested queued transaction admission on the same SQLite client is not allowed.',
      );
    }

    const admission = reserveTransactionAdmission(this.rawClient);
    const ownerToken: TransactionOwnerToken = { afterCommit: [] };
    const owners = new Map<Database.Database, TransactionOwnerToken>();
    for (const [client, token] of activeOwners ?? []) {
      if (activeOwnerTokens.get(client) === token && client.inTransaction) {
        owners.set(client, token);
      }
    }
    owners.set(this.rawClient, ownerToken);

    return {
      ...admission,
      owners,
      ownerToken,
    };
  }

  hasActiveOwnership(): boolean {
    return this.getActiveOwner() !== undefined;
  }

  private getActiveOwner(): TransactionOwnerToken | undefined {
    const contextToken = transactionOwners.getStore()?.get(this.rawClient);
    if (
      contextToken &&
      activeOwnerTokens.get(this.rawClient) === contextToken &&
      this.rawClient.inTransaction
    ) {
      return contextToken;
    }
    return undefined;
  }

  assertActiveOwnership(): void {
    if (!this.hasActiveOwnership()) {
      throw new Error('This operation requires ownership of the current SQLite transaction.');
    }
  }

  runInSavepoint<T>(fn: SynchronousTransactionCallback<T>): T {
    const owner = this.getActiveOwner();
    if (!owner) {
      throw new Error('A savepoint requires ownership of the current SQLite transaction.');
    }
    return this.runJoinedSynchronous(owner, fn, 'runInSavepoint');
  }

  /** Runs after the owning commit and before the next queued writer starts. */
  afterCommit(effect: () => undefined): void {
    const owner = this.getActiveOwner();
    if (!owner) {
      throw new Error('Registering a commit effect requires ownership of the current transaction.');
    }
    owner.afterCommit.push(effect);
  }

  private publishCommittedEffects(owner: TransactionOwnerToken): void {
    for (const effect of owner.afterCommit) {
      try {
        effect();
      } catch (error) {
        logger.warn({ error }, 'After-commit effect failed');
      }
    }
  }

  private async runQueuedSynchronous<T>(
    fn: () => T,
    entryPoint: SynchronousEntryPoint,
    afterCommit?: (result: T) => undefined,
  ): Promise<T> {
    const reservation = this.reserveAdmission();
    try {
      await reservation.previous;
      const result = transactionOwners.run(reservation.owners, () =>
        this.runOwnedSynchronous(reservation.ownerToken, fn, entryPoint),
      );
      this.publishCommittedEffects(reservation.ownerToken);
      afterCommit?.(result);
      return result;
    } finally {
      reservation.ownerToken.afterCommit.length = 0;
      reservation.release();
    }
  }

  private runOwnedSynchronous<T>(
    ownerToken: TransactionOwnerToken,
    fn: () => T,
    entryPoint: SynchronousEntryPoint,
  ): T {
    activeOwnerTokens.set(this.rawClient, ownerToken);
    try {
      return this.runInImmediateTransaction(fn, entryPoint);
    } finally {
      if (activeOwnerTokens.get(this.rawClient) === ownerToken) {
        activeOwnerTokens.delete(this.rawClient);
      }
    }
  }

  private runInImmediateTransaction<T>(fn: () => T, entryPoint: SynchronousEntryPoint): T {
    this.rawClient.exec('BEGIN IMMEDIATE');
    try {
      // A project may have moved while this writer waited for the SQLite queue.
      operatorExecution()?.assertWrite();
      const result = fn();
      this.assertSynchronous(result, entryPoint);
      this.rawClient.exec('COMMIT');
      return result;
    } catch (error) {
      this.rollbackOrLog(error);
      throw error;
    }
  }

  private runJoinedSynchronous<T>(
    owner: TransactionOwnerToken,
    fn: () => T,
    entryPoint: SynchronousEntryPoint,
  ): T {
    const previousEffects = owner.afterCommit.length;
    const savepoint = `devchain_vm_${++savepointCounter}`;
    this.rawClient.exec(`SAVEPOINT ${savepoint}`);
    try {
      const result = fn();
      this.assertSynchronous(result, entryPoint);
      this.rawClient.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      owner.afterCommit.length = previousEffects;
      this.rollbackSavepointOrLog(savepoint, error);
      throw error;
    }
  }

  private assertSynchronous(result: unknown, entryPoint: SynchronousEntryPoint): void {
    if (types.isPromise(result)) {
      void Promise.prototype.then.call(result, undefined, (err: unknown) => {
        logger.error({ err, entryPoint }, 'Rejected promise from transaction callback');
      });
    } else if (
      result === null ||
      (typeof result !== 'object' && typeof result !== 'function') ||
      !('then' in result) ||
      typeof result.then !== 'function'
    ) {
      return;
    }
    throw new TypeError(`${entryPoint} callback must be synchronous.`);
  }

  private rollbackSavepointOrLog(savepoint: string, originalError: unknown): void {
    try {
      this.rawClient.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    } catch (rollbackError) {
      logger.error(
        { rollbackError, originalError, savepoint },
        'ROLLBACK TO SAVEPOINT failed after joined transaction error',
      );
    }

    try {
      this.rawClient.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch (releaseError) {
      logger.error(
        { releaseError, originalError, savepoint },
        'RELEASE SAVEPOINT failed after joined transaction error',
      );
    }
  }

  private rollbackOrLog(originalError: unknown): void {
    try {
      this.rawClient.exec('ROLLBACK');
    } catch (rollbackError) {
      logger.error({ rollbackError, originalError }, 'ROLLBACK failed after transaction error');
    }
  }
}
