import { Inject, Injectable } from '@nestjs/common';
import type Database from 'better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { z } from 'zod';
import { DB_CONNECTION } from '../storage/db/db.provider';
import { getRawSqliteClient } from '../storage/db/sqlite-raw';
import {
  TransactionRunner,
  type SynchronousTransactionResult,
} from '../storage/db/transaction-runner';
import { GitCoordinatorRecordSchema } from './git-coordinator/git-coordinator.dto';
import type {
  GitCoordinatorRecord,
  GitFence,
  GitTransition,
} from './git-coordinator/git-coordinator.dto';

const SETTINGS_KEY = 'remotes.gitOwner';
export type GitOwner = 'home' | 'vm';
export type GitOwnerVerdict =
  | { type: 'transition'; kind: GitTransition['kind']; phase: GitTransition['phase'] }
  | 'in_sync'
  | 'legacy_home'
  | 'home_ahead'
  | 'vm_reclaimed'
  | 'vm_moved'
  | 'vm_behind';
const CachedOwnerSchema = GitCoordinatorRecordSchema.pick({ owner: true, generation: true });
type CachedOwner = z.infer<typeof CachedOwnerSchema>;
// A bare 'home' is the format saved before the VM record had generations.
const GitOwnersSchema = z.record(
  z.union([
    z.literal('home').transform((): CachedOwner => ({ owner: 'home', generation: 0 })),
    CachedOwnerSchema,
  ]),
);
const VM_OWNED: CachedOwner = { owner: 'vm', generation: 0 };

export function isTransitionVerdict(
  verdict: GitOwnerVerdict,
): verdict is Extract<GitOwnerVerdict, { type: 'transition' }> {
  return typeof verdict !== 'string';
}

/** Whether `followVm` writes the record, for this verdict and cached owner. */
export function followsVm(verdict: GitOwnerVerdict, cachedOwner: GitOwner): boolean {
  return verdict === 'vm_moved' || (verdict === 'vm_behind' && cachedOwner === 'vm');
}

function compareOwner(record: GitCoordinatorRecord, cache: CachedOwner): GitOwnerVerdict {
  if (record.transition !== null) {
    const { kind, phase } = record.transition;
    return { type: 'transition', kind, phase };
  }
  if (record.generation === cache.generation) {
    if (record.owner === cache.owner) return 'in_sync';
    if (record.owner === 'vm') return 'legacy_home';
  }
  if (record.owner === 'home') return 'home_ahead';
  if (record.generation < cache.generation) return 'vm_behind';

  return cache.owner === 'home' ||
    (record.forcedReclaim && cache.generation <= record.forcedReclaim.fromGeneration)
    ? 'vm_reclaimed'
    : 'vm_moved';
}

/**
 * This PC's persisted cache of the VM Git record's owner and generation. The VM record is the
 * authority; VM Git-folder calls carry `fence()` so the VM refuses a cache it has moved past.
 */
@Injectable()
export class GitOwnerStore {
  private readonly sqlite: Database.Database;
  private readonly transactions: TransactionRunner;
  private readonly revisions = new Map<string, number>();

  constructor(@Inject(DB_CONNECTION) db: BetterSQLite3Database) {
    this.sqlite = getRawSqliteClient(db);
    this.transactions = new TransactionRunner(this.sqlite);
  }

  get(projectId: string): GitOwner {
    return this.cached(projectId).owner;
  }

  /** The VM record generation this cache was last taken from. */
  generation(projectId: string): number {
    return this.cached(projectId).generation;
  }

  fence(projectId: string): GitFence {
    return { expectedGeneration: this.generation(projectId), transitionId: null };
  }

  /** Changes whenever the cached owner or generation changes, including in-memory only. */
  revision(projectId: string): number {
    return this.revisions.get(projectId) ?? 0;
  }

  verdict(projectId: string, record: GitCoordinatorRecord): GitOwnerVerdict {
    return compareOwner(record, this.cached(projectId));
  }

  followVm(projectId: string, record: GitCoordinatorRecord): GitOwnerVerdict {
    const { verdict } = this.write(projectId, (cache) => {
      const verdict = compareOwner(record, cache);
      return {
        verdict,
        value: followsVm(verdict, cache.owner)
          ? { owner: record.owner, generation: record.generation }
          : null,
      };
    });
    return verdict;
  }

  commitSettled(projectId: string, record: GitCoordinatorRecord): void {
    if (record.transition !== null) {
      throw new Error('Cannot cache settled Git ownership during a transition');
    }
    this.write(projectId, () => ({
      value: { owner: record.owner, generation: record.generation },
    }));
  }

  clear(projectId: string): void {
    this.write(projectId, () => ({ value: VM_OWNED }));
  }

  private cached(projectId: string): CachedOwner {
    return this.readMap()[projectId] ?? VM_OWNED;
  }

  private write<T extends { value: CachedOwner | null }>(
    projectId: string,
    decide: (current: CachedOwner) => SynchronousTransactionResult<T>,
  ): T {
    let changed = false;
    const decision = this.transactions.runImmediate<T>(() => {
      const map = this.readMap();
      const current = map[projectId] ?? VM_OWNED;
      const decision = decide(current);
      const { value } = decision;
      if (value === null) return decision;
      changed = value.owner !== current.owner || value.generation !== current.generation;
      if (value.owner === 'vm' && value.generation === 0) delete map[projectId];
      else map[projectId] = value;
      const now = new Date().toISOString();
      this.sqlite
        .prepare(
          `INSERT INTO settings (id, key, value, created_at, updated_at)
           VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(SETTINGS_KEY, JSON.stringify(map), now, now);
      return decision;
    });
    if (changed) this.revisions.set(projectId, this.revision(projectId) + 1);
    return decision;
  }

  private readMap(): Record<string, CachedOwner> {
    const row = this.sqlite
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(SETTINGS_KEY) as { value: string } | undefined;
    return row ? GitOwnersSchema.parse(JSON.parse(row.value)) : {};
  }
}
