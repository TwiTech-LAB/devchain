import {
  createOperatorProgressPolicy,
  createOperatorPermissionPolicy,
  type OperatorPermissionPolicy,
  isOperatorKeyIdentity,
  isOperatorLinkInstanceId,
  OPERATOR_LINK_MEMBER_LIMIT,
  type OperatorLinkMember,
  type OperatorVmDirectory,
} from '@devchain/shared';
import { Inject, Injectable } from '@nestjs/common';
import { AsyncResource } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { createLogger } from '../../common/logging/logger';
import type {
  OperatorMcpSettings,
  OperatorPermissionHead,
  OperatorPermissionIdentity,
} from '../settings/local/delegates/operator-mcp-settings.delegate';
import {
  approvedHelperIdentities,
  type OperatorKeyIdentity,
} from '../settings/operator-helper-settings';
import { codeReadingToWire } from '../settings/operator-public-settings';
import { SettingsService } from '../settings/services/settings.service';
import { STORAGE_SERVICE, type RemoteStorage } from '../storage/interfaces/storage.interface';

const logger = createLogger('OperatorPublicLinkService');

export const OPERATOR_LINK_RECONCILE_EVENT = 'operator-mcp.public-link.reconcile';
export const OPERATOR_LINK_ACCEPTED_EVENT = 'operator-mcp.public-link.accepted';

export function operatorPublicLinkHash(linkId: string): string {
  return createHash('sha256').update(linkId).digest('hex');
}

export function operatorPublicSettingsVersion(
  settings: OperatorMcpSettings,
  members: readonly OperatorLinkMember[],
  salt?: string,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        publicEnabled: settings.publicEnabled,
        tokenAccessEnabled: settings.tokenAccessEnabled,
        linkHash: settings.publicLinkId ? operatorPublicLinkHash(settings.publicLinkId) : null,
        tokenSha256: settings.tokenSha256,
        publicAllowlist: [...settings.publicAllowlist].sort(),
        confirmDestructive: settings.confirmDestructive,
        ...codeReadingToWire(settings.codeReadingEnabled),
        members,
        approvedHelpers: approvedHelperIdentities(settings.approvedHelpers),
        ...(salt && { salt }),
      }),
    )
    .digest('hex');
}

@Injectable()
export class OperatorPublicLinkService {
  private salt?: string;
  /** Without the transaction or the authority of a caller. */
  private readonly own = new AsyncResource(OperatorPublicLinkService.name);

  constructor(
    private readonly settings: SettingsService,
    @Inject(STORAGE_SERVICE)
    private readonly storage: Pick<
      RemoteStorage,
      | 'listRemoteOperatorLinkRegistrations'
      | 'listOperatorProgressBindings'
      | 'getOperatorPermissionDirectory'
    >,
  ) {}

  /**
   * From now on, no settings have a version that they had before. This counts at once, and nobody
   * waits for the save, because a caller can hold a transaction.
   */
  renewVersions(): void {
    const salt = randomUUID();
    this.salt = salt;
    this.own
      .runInAsyncScope(() => this.settings.saveOperatorVersionSalt(salt))
      .catch((error: unknown) => {
        logger.warn({ error }, 'Could not save the new version of the public settings');
      });
  }

  read(settings = this.settings.getOperatorMcpSettings()) {
    const remotes = this.storage.listRemoteOperatorLinkRegistrations();
    const { publicEnabled, publicLinkId, tokenSha256 } = settings;
    const tokenAccessEnabled =
      publicEnabled && settings.tokenAccessEnabled && publicLinkId !== null && tokenSha256 !== null;
    const members = this.getMembers(remotes);
    return {
      publicEnabled,
      permissionApproval: settings.permissionApproval,
      tokenAccessEnabled,
      publicResumeOf: settings.publicResumeOf,
      linkHash: tokenAccessEnabled ? operatorPublicLinkHash(publicLinkId) : null,
      tokenSha256: tokenAccessEnabled ? tokenSha256 : null,
      allowlist: [...settings.publicAllowlist].sort(),
      confirmDestructive: settings.confirmDestructive,
      ...codeReadingToWire(settings.codeReadingEnabled),
      approvedHelpers: approvedHelperIdentities(settings.approvedHelpers),
      version: operatorPublicSettingsVersion(
        settings,
        members,
        this.salt ?? this.settings.getOperatorVersionSalt(),
      ),
      remotes,
      members,
    };
  }

  disabledPermissionRevision(identity: OperatorPermissionIdentity): string {
    const generation = this.settings.getOperatorPermissionHead(identity)?.generation ?? 0;
    return createHash('sha256')
      .update(JSON.stringify(['off', identity.accountId, identity.homeInstanceId, generation]))
      .digest('hex');
  }

  permissionPublication(
    identity: OperatorPermissionIdentity,
    capable: boolean,
    link = this.read(),
  ): {
    policy?: OperatorPermissionPolicy;
    pending?: OperatorPermissionHead;
  } {
    const approval = link.permissionApproval;
    if (
      !link.publicEnabled ||
      !approval ||
      approval.accountId !== identity.accountId ||
      approval.homeInstanceId !== identity.homeInstanceId
    )
      return {};
    const previous = this.settings.getOperatorPermissionHead(identity);
    const generation = previous?.generation ?? 1;
    if (!capable)
      return previous?.revision ? { pending: { generation: generation + 1, revision: null } } : {};
    const { workspaces, projects } = this.storage.getOperatorPermissionDirectory();
    const assigned = new Map<string, string[]>();
    for (const { projectId, remoteId } of projects) {
      if (!remoteId) continue;
      const ids = assigned.get(remoteId) ?? [];
      ids.push(projectId);
      assigned.set(remoteId, ids);
    }
    const directory = {
      v: 1 as const,
      ...identity,
      controlEnabled: approval.controlEnabled,
      baseVersion: link.version,
      allowlist: link.allowlist,
      workspaces,
      projects: projects.map(({ projectId, workspaceId }) => ({ projectId, workspaceId })),
      assignments: link.members.map(({ remoteId, instanceId }) => ({
        remoteId,
        instanceId,
        projectIds: assigned.get(remoteId) ?? [],
      })),
    };
    const retry = createOperatorPermissionPolicy({ ...directory, generation });
    if (retry.revision === previous?.revision) return { policy: retry };
    const policy = previous
      ? createOperatorPermissionPolicy({ ...directory, generation: generation + 1 })
      : retry;
    return { policy, pending: { generation: policy.generation, revision: policy.revision } };
  }

  savePermissionHead(identity: OperatorPermissionIdentity, head: OperatorPermissionHead) {
    return this.settings.saveOperatorPermissionHead(identity, head);
  }

  /** The projects of each VM that is signed in. */
  assignments({ members } = this.read()) {
    const projects = new Map<string, string[]>();
    for (const { remoteId, projectId } of this.storage.listOperatorProgressBindings()) {
      const owned = projects.get(remoteId) ?? [];
      owned.push(projectId);
      projects.set(remoteId, owned);
    }
    return members.map(({ remoteId, instanceId }) => ({
      remoteId,
      instanceId,
      projectIds: projects.get(remoteId) ?? [],
    }));
  }

  progressPolicy(homeInstanceId: string, link = this.read()) {
    return createOperatorProgressPolicy({
      v: 2,
      homeInstanceId,
      baseVersion: link.version,
      allowlist: link.allowlist,
      assignments: this.assignments(link),
    });
  }

  readVmDirectory(): Promise<OperatorVmDirectory> {
    return this.settings.readOperatorVmDirectory(() => {
      const remotes = this.storage.listRemoteOperatorLinkRegistrations();
      const bindings = this.settings.getOperatorVmBindings();
      return this.getMembers(remotes, bindings).flatMap((member) => {
        const key = bindings[member.remoteId]?.key;
        return key ? [{ ...member, publicKey: key.publicKey, kid: key.kid }] : [];
      });
    });
  }

  confirmVmBinding(
    remoteId: string,
    certificateFingerprint: string,
    {
      cloudInstanceId,
      kid,
      publicKey,
    }: { cloudInstanceId: string | null } & Partial<OperatorKeyIdentity>,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    return this.settings.updateOperatorVmBinding(remoteId, (current) => {
      if (
        !isCurrent() ||
        !this.storage
          .listRemoteOperatorLinkRegistrations()
          .some(
            ({ id, tlsFingerprint }) =>
              id === remoteId && tlsFingerprint === certificateFingerprint,
          )
      ) {
        return current;
      }
      if (cloudInstanceId === null) return null;
      if (!isOperatorLinkInstanceId(cloudInstanceId)) return current;
      if (kid === undefined && publicKey === undefined) {
        return { cloudInstanceId, certificateFingerprint };
      }
      const key = { kid, publicKey };
      if (!isOperatorKeyIdentity(key)) {
        throw new Error('VM operator public key does not match its key ID');
      }
      return { cloudInstanceId, certificateFingerprint, key };
    });
  }

  private getMembers(
    remotes: ReturnType<RemoteStorage['listRemoteOperatorLinkRegistrations']>,
    bindings = this.settings.getOperatorVmBindings(),
  ): OperatorLinkMember[] {
    const members: OperatorLinkMember[] = [];
    const instanceCounts = new Map<string, number>();
    for (const { id, name, tlsFingerprint } of remotes) {
      const binding = bindings[id];
      if (!binding || binding.certificateFingerprint !== tlsFingerprint) continue;

      const instanceId = binding.cloudInstanceId;
      members.push({ remoteId: id, name, instanceId });
      instanceCounts.set(instanceId, (instanceCounts.get(instanceId) ?? 0) + 1);
    }

    return members
      .filter(({ instanceId }) => instanceCounts.get(instanceId) === 1)
      .sort((a, b) => a.remoteId.localeCompare(b.remoteId))
      .slice(0, OPERATOR_LINK_MEMBER_LIMIT);
  }
}
