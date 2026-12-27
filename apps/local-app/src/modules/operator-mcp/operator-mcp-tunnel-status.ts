import type { OperatorPermissionIdentity } from '../settings/local/delegates/operator-mcp-settings.delegate';
import type { OperatorPermissionPolicy, AcceptedOperatorProgress } from '@devchain/shared';
import { Injectable } from '@nestjs/common';
import type { HostOperatorPublicSettingsStatus } from '../remotes/contract/host-routes';
import type { OperatorMcpSettings } from '../settings/local/delegates/operator-mcp-settings.delegate';

export interface OperatorMcpVmStatus
  extends Omit<HostOperatorPublicSettingsStatus, 'cloudInstanceId'> {
  remoteId: string;
  bound: boolean;
  eligible: boolean | null;
}

export interface OperatorMcpPublicLinkStatus {
  publicStatus: 'off' | 'not-signed-in' | 'connecting' | 'unsupported' | 'active' | 'pending';
  publicEnableBlocker: 'not-signed-in' | 'unsupported' | null;
  publicUrlBase: string | null;
  publicVersion: string | null;
  publicFallbackSupported: boolean | null;
  /** Null while home cannot yet tell whether activation will also resume apps. */
  publicProgressSupported: boolean | null;
  publicProgressReference?: string;
  publicProgressPublishState?: 'accepted' | 'pending';
  publicPermissionsSupported?: boolean | null;
  publicPermissionsEnabled?: boolean;
  publicControlEnabled?: boolean;
  publicPermissionsRevision?: string | null;
  publicPermissionsPublishState?: 'accepted' | 'pending';
  publicPublishState: 'accepted' | 'pending';
  /** Absent while the relay works and no change waits. */
  publicRelay?: OperatorMcpRelayStatus;
  publicVmStatuses: OperatorMcpVmStatus[];
}

export interface OperatorMcpRelayStatus {
  problem: 'sign-in-unreachable' | 'server-too-old' | null;
  /** The latest end of the open tunnel without the sign-in service. Null: no open tunnel. */
  endsAt: string | null;
  /** A change is saved here, and the bridge has not accepted it. */
  changeWaits: boolean;
}

export type OperatorMcpLinkConnectionStatus = Omit<
  OperatorMcpPublicLinkStatus,
  'publicVmStatuses' | 'publicEnableBlocker'
> & {
  boundVmIds?: ReadonlySet<string>;
  vmEligibility?: ReadonlyMap<string, boolean>;
};

export interface OperatorSealedHomeEndpoint {
  bridgeUrl: string;
  instanceId: string;
}

/**
 * `onlyAdds`: a newer change waits, and nothing was taken away since this state was accepted.
 * `apps`: the accepted rights of apps. They can change without a new progress policy.
 */
export type AcceptedVmProgress = AcceptedOperatorProgress & {
  onlyAdds?: boolean;
  apps?: OperatorPermissionPolicy;
};

type ConnectionSource = (
  enabled: boolean,
  settings?: OperatorMcpSettings,
) => OperatorMcpLinkConnectionStatus;

@Injectable()
export class OperatorMcpTunnelStatus {
  private source?: ConnectionSource;
  private acceptsVersion?: (version: string) => boolean;
  private permissions?: () => OperatorPermissionPolicy | undefined;
  private identity?: () => OperatorPermissionIdentity | undefined;
  private acceptedProgress?: () => AcceptedVmProgress | undefined;
  private sealedHomeEndpoint?: () => OperatorSealedHomeEndpoint | null;
  private readonly vmStatuses = new Map<string, HostOperatorPublicSettingsStatus>();

  bind(
    source: ConnectionSource,
    acceptsVersion: (version: string) => boolean,
    sealedHomeEndpoint?: () => OperatorSealedHomeEndpoint | null,
    acceptedProgress?: () => AcceptedVmProgress | undefined,
    permissions?: () => OperatorPermissionPolicy | undefined,
    identity?: () => OperatorPermissionIdentity | undefined,
  ): void {
    this.permissions = permissions;
    this.identity = identity;
    this.source = source;
    this.acceptsVersion = acceptsVersion;
    this.sealedHomeEndpoint = sealedHomeEndpoint;
    this.acceptedProgress = acceptedProgress;
  }

  getAcceptedPermissions() {
    return this.permissions?.();
  }
  getPermissionIdentity() {
    return this.identity?.();
  }

  getAcceptedProgress(): AcceptedVmProgress | undefined {
    return this.acceptedProgress?.();
  }

  getSealedHomeEndpoint(): OperatorSealedHomeEndpoint | null {
    return this.sealedHomeEndpoint?.() ?? null;
  }

  isVersionAccepted(version: string): boolean {
    return this.acceptsVersion?.(version) ?? false;
  }

  recordVmStatus(remoteId: string, status: HostOperatorPublicSettingsStatus): void {
    this.vmStatuses.set(remoteId, status);
  }

  pruneVmStatuses(registered: ReadonlySet<string>): void {
    for (const id of this.vmStatuses.keys()) {
      if (!registered.has(id)) this.vmStatuses.delete(id);
    }
  }

  read(enabled: boolean, settings?: OperatorMcpSettings): OperatorMcpPublicLinkStatus {
    const current: OperatorMcpLinkConnectionStatus = this.source?.(enabled, settings) ?? {
      publicStatus: 'not-signed-in',
      publicUrlBase: null,
      publicVersion: null,
      publicFallbackSupported: null,
      publicProgressSupported: null,
      publicPublishState: 'pending',
    };
    const { boundVmIds, vmEligibility, publicStatus, ...connection } = current;
    return {
      publicProgressPublishState: 'pending',
      publicPermissionsSupported: null,
      publicPermissionsEnabled: false,
      publicControlEnabled: false,
      publicPermissionsRevision: null,
      publicPermissionsPublishState: 'pending',
      ...connection,
      publicStatus: enabled ? publicStatus : 'off',
      publicEnableBlocker:
        publicStatus === 'not-signed-in' || publicStatus === 'unsupported' ? publicStatus : null,
      publicVmStatuses: [...this.vmStatuses].map(([remoteId, status]) => {
        const bound = boundVmIds?.has(remoteId) ?? false;
        return {
          remoteId,
          appliedRevision: status.appliedRevision,
          version: status.version,
          lastConnection: status.lastConnection,
          bound,
          eligible: bound ? (vmEligibility?.get(remoteId) ?? null) : null,
        };
      }),
    };
  }
}
