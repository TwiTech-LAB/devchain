import { OPERATOR_LINK_ID_PATTERN, type OperatorVmDirectory } from '@devchain/shared';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { TransactionRunner } from '../../../storage/db/transaction-runner';
import {
  approvedHelperIdentities,
  ApprovedOperatorHelperSchema,
  RevokedOperatorHelperSchema,
} from '../../operator-helper-settings';
import { readSettingValue, writeSettingValue } from '../project-settings-slices';

const KEY = 'operatorMcp';
const REPLAY_CUTOFF_KEY = 'operatorMcp.helperAdmittedHigh';
const DIRECTORY_VERSION_KEY = 'operatorMcp.vmDirectoryVersion';
const VERSION_SALT_KEY = 'operatorMcp.publicVersionSalt';
export const OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT = 'operator-mcp.public-access.changed';

const VersionSaltSchema = z.string().uuid();
const ReplayCutoffSchema = z.number().int().safe().nonnegative();
const DirectoryVersionSchema = z.object({
  dirVersion: z.number().int().safe().positive(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
});

const HeadSchema = z
  .object({
    generation: z.number().int().safe().positive(),
    revision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  })
  .strict();
export type OperatorPermissionHead = z.infer<typeof HeadSchema>;
export interface OperatorPermissionIdentity {
  accountId: string;
  homeInstanceId: string;
}
function headKey({ accountId, homeInstanceId }: OperatorPermissionIdentity) {
  return (
    'operatorMcp.permissionHead.' +
    createHash('sha256')
      .update(JSON.stringify([accountId, homeInstanceId]))
      .digest('hex')
  );
}

const StoredSettingsSchema = z.object({
  permissionApproval: z
    .object({
      accountId: z.string().min(1),
      homeInstanceId: z.string().uuid(),
      controlEnabled: z.boolean(),
    })
    .strict()
    .optional(),
  localEnabled: z.boolean(),
  remoteEnabled: z.boolean(),
  confirmDestructive: z.boolean().default(true),
  codeReadingEnabled: z.boolean().default(true),
  tokenSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  tokenCreatedAt: z.string().datetime().nullable(),
  publicEnabled: z.boolean().default(false),
  tokenAccessEnabled: z.boolean().default(false),
  publicLinkId: z.string().regex(OPERATOR_LINK_ID_PATTERN).nullable().default(null),
  publicStoppedAt: z.string().datetime({ offset: true }).nullable().default(null),
  publicResumeOf: z.string().datetime({ offset: true }).nullable().default(null),
  publicAllowlist: z.array(z.string()).default([]),
  approvedHelpers: z.array(ApprovedOperatorHelperSchema).default([]),
  revokedHelpers: z.array(RevokedOperatorHelperSchema).default([]),
  publicLastConnection: z
    .object({ at: z.string().datetime(), ip: z.string() })
    .nullable()
    .default(null),
});

export type OperatorMcpSettings = z.infer<typeof StoredSettingsSchema>;

const DEFAULTS: z.input<typeof StoredSettingsSchema> = {
  localEnabled: true,
  remoteEnabled: false,
  confirmDestructive: true,
  codeReadingEnabled: true,
  tokenSha256: null,
  tokenCreatedAt: null,
};

export class OperatorMcpSettingsDelegate {
  private readonly transactions: TransactionRunner;

  constructor(
    private readonly sqlite: Database.Database,
    private readonly eventEmitter: EventEmitter2,
  ) {
    this.transactions = new TransactionRunner(sqlite);
  }

  read(): OperatorMcpSettings {
    const raw = readSettingValue(this.sqlite, KEY);
    if (raw === undefined) return StoredSettingsSchema.parse(DEFAULTS);
    try {
      return StoredSettingsSchema.parse(JSON.parse(raw));
    } catch {
      // An unreadable row must never reopen access.
      return StoredSettingsSchema.parse({
        ...DEFAULTS,
        localEnabled: false,
        codeReadingEnabled: false,
      });
    }
  }

  permissionHead(identity: OperatorPermissionIdentity): OperatorPermissionHead | undefined {
    const raw = readSettingValue(this.sqlite, headKey(identity));
    return raw === undefined ? undefined : HeadSchema.parse(JSON.parse(raw));
  }

  savePermissionHead(
    identity: OperatorPermissionIdentity,
    head: OperatorPermissionHead,
  ): Promise<void> {
    return this.transactions.runImmediateQueued(() => {
      const previous = this.permissionHead(identity);
      if ((previous?.generation ?? 0) + 1 !== head.generation) return;
      writeSettingValue(this.sqlite, headKey(identity), HeadSchema.parse(head));
    });
  }

  readVersionSalt(): string | undefined {
    const raw = readSettingValue(this.sqlite, VERSION_SALT_KEY);
    if (raw === undefined) return;
    try {
      return VersionSaltSchema.parse(JSON.parse(raw));
    } catch {
      // Without a salt, a version could come back that must not.
      return 'unreadable';
    }
  }

  saveVersionSalt(salt: string): Promise<void> {
    return this.transactions.runImmediateQueued(() =>
      writeSettingValue(this.sqlite, VERSION_SALT_KEY, VersionSaltSchema.parse(salt)),
    );
  }

  readReplayCutoff(): number {
    const raw = readSettingValue(this.sqlite, REPLAY_CUTOFF_KEY);
    return raw === undefined ? 0 : ReplayCutoffSchema.parse(JSON.parse(raw));
  }

  raiseReplayCutoff(ts: number): Promise<void> {
    return this.transactions.runImmediateQueued(() => {
      if (ts > this.readReplayCutoff()) writeSettingValue(this.sqlite, REPLAY_CUTOFF_KEY, ts);
    });
  }

  readVmDirectory(getVms: () => OperatorVmDirectory['vms']): Promise<OperatorVmDirectory> {
    return this.transactions.runImmediateQueued(() => {
      const vms = getVms();
      const hash = createHash('sha256').update(JSON.stringify(vms)).digest('hex');
      const raw = readSettingValue(this.sqlite, DIRECTORY_VERSION_KEY);
      const current = raw === undefined ? null : DirectoryVersionSchema.parse(JSON.parse(raw));
      if (current?.hash === hash) return { dirVersion: current.dirVersion, vms };

      const dirVersion = (current?.dirVersion ?? 0) + 1;
      writeSettingValue(
        this.sqlite,
        DIRECTORY_VERSION_KEY,
        DirectoryVersionSchema.parse({ dirVersion, hash }),
      );
      return { dirVersion, vms };
    });
  }

  update(
    mutate: (current: OperatorMcpSettings) => OperatorMcpSettings,
  ): Promise<OperatorMcpSettings> {
    return this.transactions.runImmediateQueued(() => {
      const current = this.read();
      let next = mutate(current);
      if (next === current) return current;
      if (!next.publicEnabled && next.permissionApproval)
        next = { ...next, permissionApproval: undefined };
      const permissionsChanged =
        JSON.stringify(next.permissionApproval) !== JSON.stringify(current.permissionApproval);
      // Retire the last publication even when Stop and re-enable occur between socket flushes.
      if (permissionsChanged && current.permissionApproval) {
        const previous = this.permissionHead(current.permissionApproval);
        if (previous)
          writeSettingValue(
            this.sqlite,
            headKey(current.permissionApproval),
            HeadSchema.parse({ generation: previous.generation + 1, revision: null }),
          );
      }
      writeSettingValue(this.sqlite, KEY, next);
      if (
        permissionsChanged ||
        next.publicEnabled !== current.publicEnabled ||
        next.tokenAccessEnabled !== current.tokenAccessEnabled ||
        next.publicLinkId !== current.publicLinkId ||
        next.tokenSha256 !== current.tokenSha256 ||
        next.confirmDestructive !== current.confirmDestructive ||
        next.codeReadingEnabled !== current.codeReadingEnabled ||
        JSON.stringify([...next.publicAllowlist].sort()) !==
          JSON.stringify([...current.publicAllowlist].sort()) ||
        (next.approvedHelpers !== current.approvedHelpers &&
          JSON.stringify(approvedHelperIdentities(next.approvedHelpers)) !==
            JSON.stringify(approvedHelperIdentities(current.approvedHelpers)))
      ) {
        this.transactions.afterCommit(() => {
          this.eventEmitter.emit(OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT);
        });
      }
      return next;
    });
  }
}
