import { createHash } from 'node:crypto';
import { ConflictError } from '../../../../common/errors/error-types';
import {
  OperatorVmPermissionSchema,
  type OperatorVmPermission,
  OperatorVmProgressSchema,
  type OperatorVmProgress,
} from '@devchain/shared';
import { readAbandonedProjects } from '../../../storage/local/helpers/host-abandoned-projects';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { TransactionRunner } from '../../../storage/db/transaction-runner';
import {
  OperatorPublicLastConnectionSchema,
  OperatorPublicSettingsDigestSchema,
  OperatorPublicSettingsSchema,
} from '../../operator-public-settings';
import { readSettingValue, writeSettingValue } from '../project-settings-slices';

const KEY = 'hostOperatorPublicSettings';
// Older VM binaries parse the entire base snapshot strictly.
const PROGRESS_KEY = 'hostOperatorProgress';
const PERMISSION_KEY = 'hostOperatorPermission';
const PermissionHead = z
  .object({
    generation: z.number().int().safe().positive(),
    digest: OperatorPublicSettingsDigestSchema.nullable(),
  })
  .strict();
function headKey(permission: OperatorVmPermission) {
  return (
    PERMISSION_KEY +
    '.' +
    createHash('sha256')
      .update(JSON.stringify([permission.accountId, permission.homeInstanceId]))
      .digest('hex')
  );
}
const PermissionSnapshot = z
  .object({ revision: OperatorPublicSettingsDigestSchema, permission: OperatorVmPermissionSchema })
  .strict();
export const HOST_OPERATOR_PUBLIC_SETTINGS_CHANGED_EVENT = 'host.operator-public-settings.changed';

const SnapshotSchema = z
  .object({
    revision: OperatorPublicSettingsDigestSchema,
    settings: OperatorPublicSettingsSchema,
    lastConnection: OperatorPublicLastConnectionSchema,
  })
  .strict();

export type HostOperatorPublicSettingsSnapshot = z.infer<typeof SnapshotSchema>;

export class OperatorPublicSettingsDelegate {
  private readonly transactions: TransactionRunner;

  constructor(
    private readonly sqlite: Database.Database,
    private readonly eventEmitter: EventEmitter2,
  ) {
    this.transactions = new TransactionRunner(sqlite);
  }

  read(): HostOperatorPublicSettingsSnapshot | null {
    const raw = readSettingValue(this.sqlite, KEY);
    if (raw === undefined) return null;
    try {
      return SnapshotSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  readPermission(): OperatorVmPermission | null {
    const raw = readSettingValue(this.sqlite, PERMISSION_KEY);
    if (!raw) return null;
    try {
      const { revision, permission } = PermissionSnapshot.parse(JSON.parse(raw));
      if (this.read()?.revision !== revision) return null;
      const abandoned = new Set(readAbandonedProjects(this.sqlite));
      const ids = permission.projects.map((row) => row.projectId);
      if (ids.some((id) => abandoned.has(id))) return null;
      const missing = this.sqlite
        .prepare(
          `SELECT 1 FROM json_each(?) AS assigned
           WHERE NOT EXISTS (SELECT 1 FROM projects WHERE id = assigned.value)
           LIMIT 1`,
        )
        .get(JSON.stringify(ids));
      return missing ? null : permission;
    } catch {
      return null;
    }
  }

  readProgress(): OperatorVmProgress | null {
    const raw = readSettingValue(this.sqlite, PROGRESS_KEY);
    if (!raw) return null;
    try {
      const progress = OperatorVmProgressSchema.parse(JSON.parse(raw));
      const abandoned = new Set(readAbandonedProjects(this.sqlite));
      return progress.projectIds.some((id) => abandoned.has(id)) ? null : progress;
    } catch {
      return null;
    }
  }

  update(
    mutate: (
      current: HostOperatorPublicSettingsSnapshot | null,
    ) => HostOperatorPublicSettingsSnapshot | null,
    progress?: OperatorVmProgress | null,
    permission?: OperatorVmPermission | null,
  ): Promise<HostOperatorPublicSettingsSnapshot | null> {
    return this.transactions.runImmediateQueued(() => {
      const current = this.read();
      const next = mutate(current);
      if (!next) return current;
      if (next !== current) writeSettingValue(this.sqlite, KEY, next);
      const previous = readSettingValue(this.sqlite, PROGRESS_KEY);
      const changed =
        progress !== undefined &&
        (progress ? JSON.stringify(progress) !== previous : previous !== undefined);
      if (changed) {
        if (progress) writeSettingValue(this.sqlite, PROGRESS_KEY, progress);
        else this.sqlite.prepare('DELETE FROM settings WHERE key = ?').run(PROGRESS_KEY);
      }
      const oldPermission = readSettingValue(this.sqlite, PERMISSION_KEY);
      const replace = permission !== undefined || next.revision !== current?.revision;
      const snapshot = permission ? { revision: next.revision, permission } : undefined;
      const permissionChanged = replace && JSON.stringify(snapshot) !== oldPermission;
      if (permissionChanged) {
        // A delayed update must not re-install a proof that this VM already withdrew.
        if (oldPermission) {
          const prior = PermissionSnapshot.parse(JSON.parse(oldPermission)).permission;
          if (!snapshot || headKey(prior) !== headKey(snapshot.permission)) {
            writeSettingValue(this.sqlite, headKey(prior), {
              generation: prior.generation,
              digest: null,
            });
          }
        }
        if (snapshot) {
          const key = headKey(snapshot.permission);
          const raw = readSettingValue(this.sqlite, key);
          const prior = raw && PermissionHead.parse(JSON.parse(raw));
          const { generation, digest } = snapshot.permission;
          if (
            prior &&
            (generation < prior.generation ||
              (generation === prior.generation && prior.digest !== digest))
          ) {
            throw new ConflictError('Operator permission assignment changed');
          }
          writeSettingValue(this.sqlite, key, { generation, digest });
          writeSettingValue(this.sqlite, PERMISSION_KEY, PermissionSnapshot.parse(snapshot));
        } else this.sqlite.prepare('DELETE FROM settings WHERE key = ?').run(PERMISSION_KEY);
      }
      if (changed || permissionChanged || next.revision !== current?.revision) {
        this.transactions.afterCommit(() => {
          this.eventEmitter.emit(HOST_OPERATOR_PUBLIC_SETTINGS_CHANGED_EVENT);
        });
      }
      return next;
    });
  }
}
