import {
  operatorVmPermission,
  type OperatorVmPermission,
  operatorProgressProof,
  type OperatorVmProgress,
} from '@devchain/shared';
import { OnCatalogEvent } from '../../events/catalog/on-catalog-event';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { getEnvConfig } from '../../../common/config/env.config';
import { createLogger } from '../../../common/logging/logger';
import { OperatorMcpTunnelStatus } from '../../operator-mcp/operator-mcp-tunnel-status';
import {
  OPERATOR_LINK_ACCEPTED_EVENT,
  OPERATOR_LINK_RECONCILE_EVENT,
  OperatorPublicLinkService,
} from '../../operator-mcp/operator-public-link.service';
import { OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT } from '../../settings/local/delegates/operator-mcp-settings.delegate';
import {
  codeReadingFromWire,
  codeReadingToWire,
  type OperatorPublicSettings,
} from '../../settings/operator-public-settings';
import {
  OPERATOR_DIRECTORY_CHANGED_EVENT,
  REMOTE_REGISTRATIONS_CHANGED_EVENT,
} from '../../storage/remote-registration-events';
import { isClaimedHost } from '../host-api-key';
import { operatorPublicSettingsRevision } from '../host/host-operator-public-settings-revision';
import { RemoteHostClient } from '../operations/remote-host.client';
import type { RemoteHealthState } from '../ports/remote-health.port';

const logger = createLogger('RemoteOperatorPublicSettingsService');

@Injectable()
export class RemoteOperatorPublicSettingsService implements OnModuleDestroy {
  private readonly pushing = new Map<string, Promise<void>>();
  private readonly rerun = new Set<string>();
  private health?: (remoteId: string) => RemoteHealthState;
  private stopped = false;
  private registrationGeneration = 0;

  constructor(
    private readonly link: OperatorPublicLinkService,
    private readonly tunnel: OperatorMcpTunnelStatus,
    private readonly host: RemoteHostClient,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  useHealth(read: (remoteId: string) => RemoteHealthState): void {
    this.health = read;
  }

  onModuleDestroy(): void {
    this.stopped = true;
    this.rerun.clear();
  }

  reconcile(): void {
    this.eventEmitter.emit(OPERATOR_LINK_RECONCILE_EVENT);
  }

  @OnEvent(OPERATOR_MCP_PUBLIC_ACCESS_CHANGED_EVENT)
  handlePublicSettingsChanged(): void {
    const link = this.link.read();
    if (!link.tokenAccessEnabled || !link.permissionApproval) this.pushNow();
  }

  @OnEvent(OPERATOR_DIRECTORY_CHANGED_EVENT)
  @OnCatalogEvent('remote.binding.changed')
  handleBindingChanged(): void {
    this.reconcile();
    this.pushNow();
  }

  @OnEvent(REMOTE_REGISTRATIONS_CHANGED_EVENT)
  handleRegistrationsChanged(): void {
    this.registrationGeneration++;
    const { remotes } = this.link.read();
    this.tunnel.pruneVmStatuses(new Set(remotes.map(({ id }) => id)));
    this.reconcile();
  }

  @OnEvent(OPERATOR_LINK_ACCEPTED_EVENT)
  pushNow(): void {
    for (const { id } of this.link.read().remotes) {
      if (this.pushing.has(id)) this.rerun.add(id);
      else void this.pushIfChanged(id);
    }
  }

  pushIfChanged(remoteId: string): Promise<void> {
    if (!this.canPush(remoteId)) return Promise.resolve();
    const pending = this.pushing.get(remoteId);
    if (pending) return pending;

    const work = this.push(remoteId)
      .catch(() => {
        logger.debug({ remoteId }, 'Operator public settings push failed; next poll will retry');
      })
      .finally(() => {
        this.pushing.delete(remoteId);
        if (this.rerun.delete(remoteId)) void this.pushIfChanged(remoteId);
      });
    this.pushing.set(remoteId, work);
    return work;
  }

  private canPush(remoteId: string): boolean {
    const state = this.health?.(remoteId);
    return Boolean(
      !this.stopped &&
        state?.online &&
        state.versionMatches &&
        !state.apiKeyRejected &&
        !isClaimedHost(getEnvConfig().DEVCHAIN_HOST_ETC_DIR),
    );
  }

  private async push(remoteId: string): Promise<void> {
    const generation = this.registrationGeneration;
    const isCurrent = () => generation === this.registrationGeneration && this.canPush(remoteId);
    const { status, certificateFingerprint } =
      await this.host.getOperatorPublicSettingsStatus(remoteId);
    if (!isCurrent()) return;

    const changed = await this.link.confirmVmBinding(
      remoteId,
      certificateFingerprint,
      status,
      isCurrent,
    );
    if (!isCurrent()) return;

    // Before the settings, because this can give them a new version.
    const last = this.tunnel.getAcceptedProgress();
    const link = this.link.read();
    const remote = link.remotes.find(({ id }) => id === remoteId);
    if (!remote || remote.tlsFingerprint !== certificateFingerprint) return;
    this.tunnel.recordVmStatus(remoteId, status);
    if (changed) this.reconcile();
    // This VM holds the accepted state, and the waiting change only adds access. The bridge asks
    // the VM with the accepted proof until then, and the accepted event starts this push again.
    const own = last?.onlyAdds && last.policy.assignments.find((a) => a.remoteId === remoteId);
    if (own && status.progress?.digest === operatorProgressProof(last.policy, own).digest) {
      // The progress proof does not show the rights of apps. The bridge can accept less while this
      // VM is off, and the VM then still holds more.
      const held = status.permissions?.digest;
      const apps = last.apps && operatorVmPermission(last.apps, own.instanceId);
      if (!held || held === apps?.digest) return;
    }
    const {
      publicEnabled,
      tokenAccessEnabled,
      version,
      linkHash,
      allowlist,
      confirmDestructive,
      approvedHelpers,
    } = link;
    const tokenPending = tokenAccessEnabled && !this.tunnel.isVersionAccepted(version);

    const settings: OperatorPublicSettings = {
      publicEnabled,
      tokenAccessEnabled,
      version,
      linkHash,
      allowlist,
      confirmDestructive,
      approvedHelpers,
      ...codeReadingToWire(codeReadingFromWire(link)),
      remoteId,
      name: remote.name,
    };
    const revision = operatorPublicSettingsRevision(settings);
    let progress: OperatorVmProgress | null | undefined = null;
    if (publicEnabled && status.progress && status.cloudInstanceId) {
      const accepted = tokenPending ? undefined : this.tunnel.getAcceptedProgress();
      const home = accepted?.policy.homeInstanceId ?? status.progress.homeInstanceId;
      if (home) {
        const policy = this.link.progressPolicy(home, link);
        const assignment = policy.assignments.find(
          (a) => a.remoteId === remoteId && a.instanceId === status.cloudInstanceId,
        );
        if (assignment) {
          const proof = operatorProgressProof(policy, assignment);
          if (accepted?.policy.revision === policy.revision) {
            progress = {
              ...assignment,
              ...proof,
              baseRevision: revision,
              baseVersion: version,
              confirmedAt: accepted.confirmedAt,
            };
          } else if (
            status.appliedRevision === revision &&
            status.progress.digest === proof.digest
          ) {
            // A disconnected Home can preserve an unchanged, previously accepted assignment.
            progress = undefined;
          }
        }
      }
    }
    if (tokenPending) {
      // Withdraw only the proof the VM reported. Its manual link and helpers stay as applied.
      if (progress !== undefined && status.progress?.digest && status.appliedRevision) {
        await this.host.putOperatorPublicSettings(remoteId, {
          revision: status.appliedRevision,
          expectedProgressDigest: status.progress.digest,
          progress: null,
        });
      }
    } else if (
      status.appliedRevision !== revision ||
      (progress !== undefined &&
        status.progress &&
        status.progress.digest !== (progress?.digest ?? null))
    ) {
      await this.host.putOperatorPublicSettings(remoteId, {
        revision,
        settings,
        ...(status.progress && { progress }),
      });
    }

    // Install the proof conditionally after the base. A VM signed into a different
    // account can reject the proof without blocking its manual link or progress.
    if (!status.permissions || !isCurrent()) return;
    const appliedRevision = tokenPending ? status.appliedRevision : revision;
    if (!appliedRevision) return;
    const expectedPermissionDigest =
      status.appliedRevision === appliedRevision ? status.permissions.digest : null;
    const current = this.link.read();
    if (current.version !== version) return;
    let permission: OperatorVmPermission | null = null;
    if (publicEnabled && current.permissionApproval && status.cloudInstanceId) {
      const { accountId, homeInstanceId } = current.permissionApproval;
      const policy = this.link.permissionPublication(
        { accountId, homeInstanceId },
        true,
        current,
      ).policy;
      const vm = policy && operatorVmPermission(policy, status.cloudInstanceId);
      if (vm && vm.remoteId === remoteId) {
        if (!tokenPending && this.tunnel.getAcceptedPermissions()?.revision === vm.revision) {
          permission = vm;
        } else if (appliedRevision === revision && expectedPermissionDigest === vm.digest) {
          return;
        }
      }
    }
    if (expectedPermissionDigest !== (permission?.digest ?? null)) {
      await this.host.putOperatorPublicSettings(remoteId, {
        revision: appliedRevision,
        expectedPermissionDigest,
        permission,
      });
    }
  }
}
