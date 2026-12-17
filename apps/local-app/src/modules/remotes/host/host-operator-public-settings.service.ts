import {
  operatorProgressIpAllowed,
  operatorProgressProof,
  type OperatorVmProgress,
  type OperatorVmPermission,
} from '@devchain/shared';
import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { createLogger } from '../../../common/logging/logger';
import { TunnelKeypairService } from '../../cloud-tunnel/services/tunnel-keypair.service';
import { CloudSessionManagerService } from '../../cloud/services/cloud-session-manager.service';
import { E2eeKeypairService } from '../../e2ee/services/e2ee-keypair.service';
import { buildAllowlist } from '../../operator-mcp/operator-mcp-allowlist';
import type { OperatorKeyIdentity } from '../../settings/operator-helper-settings';
import {
  findApprovedOperatorHelper,
  type OperatorPublicSettings,
} from '../../settings/operator-public-settings';
import { SettingsService } from '../../settings/services/settings.service';
import type {
  HostOperatorPublicSettings,
  HostOperatorPublicSettingsStatus,
} from '../contract/host-routes';
import { operatorPublicSettingsRevision } from './host-operator-public-settings-revision';

const logger = createLogger('HostOperatorPublicSettingsService');

@Injectable()
export class HostOperatorPublicSettingsService {
  constructor(
    private readonly settings: SettingsService,
    private readonly keypair: TunnelKeypairService,
    private readonly cloudSession: CloudSessionManagerService,
    private readonly e2eeKeypair: E2eeKeypairService,
  ) {}

  getSnapshot() {
    return this.settings.getHostOperatorPublicSettings();
  }

  getApprovedHelper(kid: string): OperatorKeyIdentity | null {
    return findApprovedOperatorHelper(this.getSnapshot()?.settings, kid);
  }

  private matchesPermission(base: OperatorPublicSettings, vm: OperatorVmPermission): boolean {
    const session = this.cloudSession.getStatus();
    return (
      session.connected &&
      session.userId === vm.accountId &&
      this.keypair.getInstanceId() === vm.instanceId &&
      base.publicEnabled &&
      vm.remoteId === base.remoteId &&
      vm.baseVersion === base.version &&
      JSON.stringify(base.allowlist) === JSON.stringify(vm.allowlist)
    );
  }

  getPermission(snapshot = this.getSnapshot()): OperatorVmPermission | null {
    if (!snapshot || snapshot.revision !== operatorPublicSettingsRevision(snapshot.settings))
      return null;
    const permission = this.settings.getHostOperatorPermission();
    return permission && this.matchesPermission(snapshot.settings, permission) ? permission : null;
  }

  private matchesProgress(
    base: { revision: string; settings: OperatorPublicSettings },
    progress: OperatorVmProgress,
  ): boolean {
    const { settings, revision } = base;
    return (
      settings.publicEnabled &&
      settings.remoteId === progress.remoteId &&
      settings.version === progress.baseVersion &&
      revision === progress.baseRevision &&
      progress.instanceId !== progress.homeInstanceId &&
      this.cloudSession.getStatus().connected &&
      this.keypair.getInstanceId() === progress.instanceId &&
      operatorProgressProof({ ...progress, allowlist: settings.allowlist }, progress).digest ===
        progress.digest
    );
  }

  getProgress(snapshot = this.getSnapshot()): OperatorVmProgress | null {
    if (!snapshot) return null;
    const progress = this.settings.getHostOperatorProgress();
    if (
      !progress ||
      snapshot.revision !== operatorPublicSettingsRevision(snapshot.settings) ||
      !this.matchesProgress(snapshot, progress)
    )
      return null;
    return progress;
  }

  checkProgress(clientIp: string, revision: string, digest: string) {
    const snapshot = this.getSnapshot();
    const progress = this.getProgress(snapshot);
    if (!snapshot || !progress || revision !== progress.revision || digest !== progress.digest)
      return { kind: 'disabled' } as const;
    if (!operatorProgressIpAllowed(clientIp, snapshot.settings.allowlist))
      return { kind: 'forbidden' } as const;
    return { kind: 'admitted', progress } as const;
  }

  async status(
    includeProgress = false,
    includePermissions = false,
  ): Promise<HostOperatorPublicSettingsStatus> {
    let key: OperatorKeyIdentity | undefined;
    try {
      const { kid, publicKeyB64 } = await this.e2eeKeypair.exportPublic();
      key = { kid, publicKey: Buffer.from(publicKeyB64, 'base64').toString('base64url') };
    } catch {
      logger.warn('Failed to export the VM operator public key');
    }

    const snapshot = this.getSnapshot();
    const progress = includeProgress ? this.getProgress(snapshot) : null;
    return {
      ...(includePermissions && {
        permissions: { v: 1 as const, digest: this.getPermission(snapshot)?.digest ?? null },
      }),
      ...(includeProgress && {
        progress: {
          v: 2 as const,
          digest: progress?.digest ?? null,
          homeInstanceId: progress?.homeInstanceId,
        },
      }),
      appliedRevision: snapshot?.revision ?? null,
      version: snapshot?.settings.version ?? null,
      cloudInstanceId: this.cloudSession.getStatus().connected
        ? this.keypair.getInstanceId()
        : null,
      lastConnection: snapshot?.lastConnection ?? null,
      ...key,
    };
  }

  private checkPermissionUpdate(
    settings: OperatorPublicSettings,
    permission?: OperatorVmPermission | null,
  ) {
    if (!permission) return;
    if (!this.matchesPermission(settings, permission))
      throw new BadRequestException('Mismatched operator permission assignment');
  }

  async accept(update: HostOperatorPublicSettings): Promise<void> {
    if ('expectedPermissionDigest' in update) {
      await this.settings.updateHostOperatorPublicSettings(
        (current) => {
          if (
            !current ||
            current.revision !== update.revision ||
            (this.getPermission(current)?.digest ?? null) !== update.expectedPermissionDigest
          )
            throw new ConflictException('Operator permission assignment changed');
          this.checkPermissionUpdate(current.settings, update.permission);
          return current;
        },
        undefined,
        update.permission,
      );
      return;
    }
    if ('expectedProgressDigest' in update) {
      // A delayed withdrawal must not clear a newer assignment with the same base revision.
      await this.settings.updateHostOperatorPublicSettings((current) => {
        if (
          current?.revision !== update.revision ||
          this.settings.getHostOperatorProgress()?.digest !== update.expectedProgressDigest
        ) {
          throw new ConflictException('Operator progress assignment changed');
        }
        return current;
      }, null);
      return;
    }
    const { revision, settings, progress } = update;
    if (revision !== operatorPublicSettingsRevision(settings)) {
      throw new BadRequestException('Invalid operator public settings revision');
    }

    try {
      buildAllowlist(settings.allowlist);
    } catch {
      throw new BadRequestException('Invalid operator public settings allowlist');
    }

    if (progress && !this.matchesProgress({ revision, settings }, progress)) {
      throw new BadRequestException('Mismatched operator progress assignment');
    }
    await this.settings.updateHostOperatorPublicSettings(
      (current) => {
        this.checkPermissionUpdate(settings, update.permission);
        return current?.revision === revision
          ? current
          : { revision, settings, lastConnection: current?.lastConnection ?? null };
      },
      progress ?? null,
      update.permission,
    );
  }
}
