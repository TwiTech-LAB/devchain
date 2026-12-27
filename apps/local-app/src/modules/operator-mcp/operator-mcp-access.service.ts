import {
  isOperatorLinkHash,
  OPERATOR_TOKEN_PREFIX,
  readOperatorBearerToken,
} from '@devchain/shared';
import { EventLogService } from '../events/services/event-log.service';
import { Injectable, Optional } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { getEnvConfig } from '../../common/config/env.config';
import { AppError } from '../../common/errors/error-types';
import { isClaimedHost } from '../remotes/host-api-key';
import type { RoutineAnswersChange } from '../settings/local/delegates/operator-routine-answers.delegate';
import type { OperatorMcpSettings } from '../settings/local/delegates/operator-mcp-settings.delegate';
import { SettingsService } from '../settings/services/settings.service';
import type { HostOperatorPublicSettingsSnapshot } from '../settings/local/delegates/operator-public-settings.delegate';
import {
  OperatorPublicSettingsDigestSchema,
  type OperatorPublicSettings,
} from '../settings/operator-public-settings';
import { buildAllowlist, isIpAllowed, parseIp, type IpAddress } from './operator-mcp-allowlist';
import {
  OperatorMcpTunnelStatus,
  type OperatorMcpPublicLinkStatus,
} from './operator-mcp-tunnel-status';

export interface OperatorMcpConfig extends OperatorMcpPublicLinkStatus {
  localEnabled: boolean;
  remoteEnabled: boolean;
  confirmDestructive: boolean;
  codeReadingEnabled: boolean;
  hasToken: boolean;
  tokenCreatedAt: string | null;
  claimedHost: boolean;
  publicEnabled: boolean;
  tokenAccessEnabled: boolean;
  publicStoppedAt: string | null;
  publicAllowlist: string[];
  publicLastConnection: OperatorMcpSettings['publicLastConnection'];
  hasPublicLink: boolean;
  hasApprovedHelpers: boolean;
}

/** The switches that a person can change. The config route parses its body with this schema. */
export const OperatorMcpConfigPatchSchema = z
  .object({
    localEnabled: z.boolean().optional(),
    remoteEnabled: z.boolean().optional(),
    confirmDestructive: z.boolean().optional(),
    codeReadingEnabled: z.boolean().optional(),
    publicEnabled: z.boolean().optional(),
    tokenAccessEnabled: z.boolean().optional(),
    publicAllowlist: z.array(z.string()).optional(),
  })
  .strict();

export type OperatorMcpConfigPatch = z.infer<typeof OperatorMcpConfigPatchSchema>;

export const OperatorPermissionsRequestSchema = z
  .object({
    enabled: z.boolean(),
    controlEnabled: z.boolean(),
    expectedPublicVersion: OperatorPublicSettingsDigestSchema,
    expectedPermissionsRevision: OperatorPublicSettingsDigestSchema.nullable(),
    expectedStoppedAt: z.string().datetime({ offset: true }).nullable(),
    expectedPermissionsSupported: z.boolean(),
  })
  .strict()
  .refine((value) => value.enabled || !value.controlEnabled);
export type OperatorPermissionsRequest = z.infer<typeof OperatorPermissionsRequestSchema>;

export const OperatorEnablePublicSchema = z
  .object({
    method: z.enum(['link', 'encrypted-only']),
    expectedStoppedAt: z.string().datetime({ offset: true }).nullable(),
    expectedPublicVersion: OperatorPublicSettingsDigestSchema.nullable(),
    expectedProgressSupported: z.boolean().optional(),
  })
  .strict();

export type OperatorEnablePublicRequest = z.infer<typeof OperatorEnablePublicSchema>;

/** The body of a token request. Without `createOnly`, the request replaces the token. */
export const OperatorTokenRequestSchema = z
  .object({ createOnly: z.boolean().optional() })
  .strict()
  .default({});

export type OperatorTokenRequest = z.infer<typeof OperatorTokenRequestSchema>;

type PublicAdmission = 'disabled' | 'forbidden' | 'unauthorized' | 'admitted';
interface PublicCaller {
  linkHash: string;
  clientIp?: string | null;
  authorization?: string | null;
}
type FallbackAdmission =
  | { kind: 'disabled' | 'forbidden' }
  | { kind: 'admitted'; settings: OperatorPublicSettings };

const LAST_CONNECTION_INTERVAL_MS = 60_000;

@Injectable()
export class OperatorMcpAccessService {
  constructor(
    private readonly settings: SettingsService,
    private readonly tunnelStatus: OperatorMcpTunnelStatus,
    @Optional() private readonly events?: EventLogService,
  ) {}

  getConfig(): OperatorMcpConfig {
    return this.toConfig(this.settings.getOperatorMcpSettings());
  }

  private assertRoutineAnswersHome() {
    if (this.isClaimed())
      throw new AppError(
        'Manage routine questions on Home.',
        'OPERATOR_ROUTINE_ANSWERS_HOME_ONLY',
        409,
      );
  }

  getRoutineAnswers() {
    this.assertRoutineAnswersHome();
    return this.settings.getOperatorRoutineAnswers();
  }

  async updateRoutineAnswers(change: RoutineAnswersChange) {
    const snapshot = await this.settings.updateOperatorRoutineAnswers(change, () =>
      this.assertRoutineAnswersHome(),
    );
    await this.events?.recordPublished({
      name: 'operator.routineAnswers.changed',
      payload: change,
    });
    return snapshot;
  }

  isLocalEnabled(): boolean {
    return this.settings.getOperatorMcpSettings().localEnabled;
  }

  isCodeReadingEnabled(): boolean {
    return this.settings.getOperatorMcpSettings().codeReadingEnabled;
  }

  shouldConfirmDestructive(): boolean {
    return this.settings.getOperatorMcpSettings().confirmDestructive;
  }

  checkRemote(authorization: string | undefined): 'disabled' | 'unauthorized' | 'admitted' {
    const { remoteEnabled, tokenSha256 } = this.settings.getOperatorMcpSettings();
    if (!remoteEnabled || this.isClaimed()) return 'disabled';
    return hasValidToken(authorization, tokenSha256) ? 'admitted' : 'unauthorized';
  }

  /**
   * What admits a caller now. When the value changes during a long call, the access of the
   * caller can be gone. A call of the public link brings its own check, so a change of another
   * address or switch does not end it. An OAuth call has no value here, because its authority
   * is checked again with each result.
   */
  admissionState(caller: {
    kind: string;
    kid?: string;
    fallback?: object;
    isAdmitted?: () => boolean;
  }): string {
    const settings = this.settings.getOperatorMcpSettings();
    if (caller.kind === 'oauth') return '';
    // The version of the pushed settings covers the switches, the link, the IPs and the helpers.
    if (caller.fallback)
      return this.settings.getHostOperatorPublicSettings()?.settings.version ?? '';
    const { publicEnabled } = settings;
    switch (caller.kind) {
      case 'local':
        return JSON.stringify([settings.localEnabled]);
      case 'helper': {
        const helper = settings.approvedHelpers.find(({ kid }) => kid === caller.kid);
        return JSON.stringify([publicEnabled, helper?.approvedAt]);
      }
      default:
        if (caller.isAdmitted) return String(caller.isAdmitted());
        return JSON.stringify([settings.remoteEnabled, settings.tokenSha256]);
    }
  }

  isProgressEnabled(): boolean {
    return !this.isClaimed();
  }

  checkProgress(clientIp: string): Exclude<PublicAdmission, 'unauthorized'> {
    if (!this.isProgressEnabled()) return 'disabled';
    const { publicEnabled, publicAllowlist } = this.settings.getOperatorMcpSettings();
    if (!publicEnabled) return 'disabled';
    const ip = parseIp(clientIp);
    return ip && isIpAllowed(ip, publicAllowlist) ? 'admitted' : 'forbidden';
  }

  /** The same check as `checkPublic` for a call that already runs. It records nothing. */
  admitsPublic(caller: PublicCaller): boolean {
    return this.admitPublic(this.settings.getOperatorMcpSettings(), caller) === 'admitted';
  }

  private admitPublic(
    settings: OperatorMcpSettings,
    { linkHash, clientIp, authorization }: PublicCaller,
  ): PublicAdmission {
    return this.hasActivePublicLink(settings, linkHash)
      ? checkPublicCaller(settings, parseIp(clientIp), authorization)
      : 'disabled';
  }

  async checkPublic(caller: PublicCaller): Promise<PublicAdmission> {
    const settings = this.settings.getOperatorMcpSettings();
    const ip = parseIp(caller.clientIp);
    const admit = (current: OperatorMcpSettings) => this.admitPublic(current, caller);
    let admission = admit(settings);
    if (
      admission !== 'admitted' ||
      !ip ||
      !shouldRecordConnection(settings.publicLastConnection, ip.value, Date.now())
    ) {
      return admission;
    }

    await this.settings.updateOperatorMcpSettings((current) => {
      // The settings may have changed while this call waited for the write queue.
      admission = admit(current);
      const now = Date.now();
      if (
        admission !== 'admitted' ||
        !shouldRecordConnection(current.publicLastConnection, ip.value, now)
      )
        return current;
      return {
        ...current,
        publicLastConnection: { at: new Date(now).toISOString(), ip: ip.value },
      };
    });
    return admission;
  }

  async checkPublicFallback({
    linkHash,
    version,
    clientIp,
  }: {
    linkHash: string;
    version: string;
    clientIp: string | null;
  }): Promise<FallbackAdmission> {
    if (!isOperatorLinkHash(linkHash)) return { kind: 'disabled' };
    const hash = Buffer.from(linkHash, 'hex');
    const ip = parseIp(clientIp);
    const admit = (snapshot: HostOperatorPublicSettingsSnapshot | null): FallbackAdmission => {
      const settings = snapshot?.settings;
      if (
        !this.isClaimed() ||
        !settings?.publicEnabled ||
        !settings.tokenAccessEnabled ||
        !settings.linkHash ||
        settings.version !== version ||
        !timingSafeEqual(hash, Buffer.from(settings.linkHash, 'hex'))
      ) {
        return { kind: 'disabled' };
      }
      if (!isIpAllowed(ip, settings.allowlist)) return { kind: 'forbidden' };
      return { kind: 'admitted', settings };
    };

    const snapshot = this.settings.getHostOperatorPublicSettings();
    let admission = admit(snapshot);
    if (
      !snapshot ||
      admission.kind !== 'admitted' ||
      !ip ||
      !shouldRecordConnection(snapshot.lastConnection, ip.value, Date.now())
    ) {
      return admission;
    }

    await this.settings.updateHostOperatorPublicSettings((current) => {
      admission = admit(current);
      const now = Date.now();
      if (
        !current ||
        admission.kind !== 'admitted' ||
        !shouldRecordConnection(current.lastConnection, ip.value, now)
      ) {
        return current;
      }
      return { ...current, lastConnection: { at: new Date(now).toISOString(), ip: ip.value } };
    });
    return admission;
  }

  async updateConfig(patch: OperatorMcpConfigPatch): Promise<OperatorMcpConfig> {
    const publicAllowlist = patch.publicAllowlist && [
      ...new Set(patch.publicAllowlist.map((entry) => entry.trim())),
    ];
    if (publicAllowlist) buildAllowlist(publicAllowlist);

    const next = await this.settings.updateOperatorMcpSettings((current) => {
      const enablingPublicAccess =
        patch.publicEnabled === true || patch.tokenAccessEnabled === true;
      if ((enablingPublicAccess || patch.remoteEnabled === true) && this.isClaimed()) {
        const access = enablingPublicAccess ? 'public' : 'remote';
        throw new AppError(
          `Enable ${access} access on home DevChain.`,
          enablingPublicAccess ? 'OPERATOR_PUBLIC_HOME_ONLY' : 'OPERATOR_REMOTE_HOME_ONLY',
          409,
        );
      }
      // Home publishes this setting to its VMs; a VM copy would never take effect.
      if (patch.codeReadingEnabled !== undefined && this.isClaimed()) {
        throw new AppError(
          'Change code reading on home DevChain.',
          'OPERATOR_CODE_READING_HOME_ONLY',
          409,
        );
      }
      if (
        (patch.remoteEnabled === true || patch.tokenAccessEnabled === true) &&
        !current.tokenSha256
      ) {
        const access = patch.tokenAccessEnabled === true ? 'token' : 'remote';
        throw new AppError(
          `Create a token before enabling ${access} access.`,
          'OPERATOR_TOKEN_REQUIRED',
          409,
        );
      }
      return {
        ...current,
        ...patch,
        publicAllowlist: publicAllowlist ?? current.publicAllowlist,
        publicLinkId:
          current.publicLinkId ?? (patch.tokenAccessEnabled === true ? createPublicLinkId() : null),
        publicResumeOf:
          patch.publicEnabled === true ? current.publicStoppedAt : current.publicResumeOf,
      };
    });
    return this.toConfig(next);
  }

  async updatePermissions(input: OperatorPermissionsRequest): Promise<OperatorMcpConfig> {
    const next = await this.settings.updateOperatorMcpSettings((current) => {
      if (this.isClaimed())
        throw new AppError('Manage app access on Home.', 'OPERATOR_PUBLIC_HOME_ONLY', 409);
      const identity = this.tunnelStatus.getPermissionIdentity();
      const status = this.tunnelStatus.read(current.publicEnabled, current);
      const approved = current.permissionApproval;
      // Apps go on while a change waits. So taking a mode away must also work then.
      const grows =
        input.enabled &&
        (approved?.accountId !== identity?.accountId ||
          approved?.homeInstanceId !== identity?.homeInstanceId ||
          (input.controlEnabled && !approved?.controlEnabled));
      if (
        !identity ||
        !current.publicEnabled ||
        current.publicStoppedAt ||
        current.publicResumeOf ||
        status.publicVersion !== input.expectedPublicVersion ||
        status.publicPermissionsRevision !== input.expectedPermissionsRevision ||
        !isSameInstant(current.publicStoppedAt, input.expectedStoppedAt) ||
        status.publicPermissionsSupported !== input.expectedPermissionsSupported ||
        (grows &&
          (!status.publicPermissionsSupported ||
            !status.publicPermissionsRevision ||
            status.publicStatus !== 'active'))
      ) {
        throw new AppError(
          'Settings changed. Review and try again.',
          'OPERATOR_PUBLIC_SETTINGS_CHANGED',
          409,
        );
      }
      return {
        ...current,
        permissionApproval: input.enabled
          ? { ...identity, controlEnabled: input.controlEnabled }
          : undefined,
      };
    });
    return this.toConfig(next);
  }

  async enablePublic({
    method,
    expectedStoppedAt,
    expectedPublicVersion,
    // Older clients can only describe activation without apps.
    expectedProgressSupported = false,
  }: OperatorEnablePublicRequest): Promise<{
    config: OperatorMcpConfig;
    token: string | null;
    linkId: string | null;
  }> {
    let token: string | null = null;
    const next = await this.settings.updateOperatorMcpSettings((current) => {
      if (this.isClaimed()) {
        throw new AppError(
          'Enable public access on home DevChain.',
          'OPERATOR_PUBLIC_HOME_ONLY',
          409,
        );
      }
      const { publicEnableBlocker, publicVersion, publicProgressSupported } =
        this.tunnelStatus.read(current.publicEnabled, current);
      if (publicEnableBlocker === 'not-signed-in') {
        throw new AppError(
          'Sign in to DevChain Cloud on this PC.',
          'OPERATOR_PUBLIC_NOT_SIGNED_IN',
          409,
        );
      }
      if (publicEnableBlocker === 'unsupported') {
        throw new AppError(
          'Update DevChain Cloud to support Public access.',
          'OPERATOR_PUBLIC_UNSUPPORTED',
          409,
        );
      }
      if (
        publicVersion === null ||
        publicVersion !== expectedPublicVersion ||
        publicProgressSupported !== expectedProgressSupported ||
        !isSameInstant(current.publicStoppedAt, expectedStoppedAt)
      ) {
        throw new AppError(
          'Settings changed. Review and try again.',
          'OPERATOR_PUBLIC_SETTINGS_CHANGED',
          409,
        );
      }

      const enabled = { ...current, publicEnabled: true, publicResumeOf: current.publicStoppedAt };
      if (method === 'encrypted-only') {
        if (current.publicEnabled && current.tokenAccessEnabled) {
          throw new AppError('Disable the public link first.', 'OPERATOR_PUBLIC_LINK_ENABLED', 409);
        }
        return { ...enabled, tokenAccessEnabled: false };
      }

      if (!current.tokenSha256) {
        const created = createToken();
        token = created.token;
        enabled.tokenSha256 = created.tokenSha256;
        enabled.tokenCreatedAt = created.tokenCreatedAt;
      }
      return {
        ...enabled,
        tokenAccessEnabled: true,
        publicLinkId: current.publicLinkId ?? createPublicLinkId(),
      };
    });
    return {
      config: this.toConfig(next),
      token,
      linkId: method === 'link' ? next.publicLinkId : null,
    };
  }

  async applyPublicLinkStop(stoppedAt: string): Promise<void> {
    if (this.isClaimed()) return;
    await this.settings.updateOperatorMcpSettings((current) => {
      if (isSameInstant(current.publicResumeOf, stoppedAt)) return current;
      if (
        !current.publicEnabled &&
        !current.tokenAccessEnabled &&
        current.publicLinkId === null &&
        current.publicResumeOf === null &&
        isSameInstant(current.publicStoppedAt, stoppedAt)
      ) {
        return current;
      }
      return {
        ...current,
        publicEnabled: false,
        permissionApproval: undefined,
        tokenAccessEnabled: false,
        publicLinkId: null,
        publicStoppedAt: stoppedAt,
        publicResumeOf: null,
      };
    });
  }

  async acknowledgePublicLinkResume(resume: string): Promise<void> {
    if (this.isClaimed()) return;
    await this.settings.updateOperatorMcpSettings((current) =>
      isSameInstant(current.publicResumeOf, resume)
        ? { ...current, publicStoppedAt: null, publicResumeOf: null }
        : current,
    );
  }

  async replaceToken({ createOnly = false }: OperatorTokenRequest = {}): Promise<{
    token: string;
    tokenCreatedAt: string;
  }> {
    const { token, tokenSha256, tokenCreatedAt } = createToken();
    await this.settings.updateOperatorMcpSettings((current) => {
      if (createOnly && current.tokenSha256) {
        throw new AppError(
          'An Operator MCP token already exists. Replace it to create a new one.',
          'OPERATOR_TOKEN_EXISTS',
          409,
        );
      }
      return { ...current, tokenSha256, tokenCreatedAt };
    });
    return { token, tokenCreatedAt };
  }

  async removeToken(): Promise<OperatorMcpConfig> {
    const next = await this.settings.updateOperatorMcpSettings((current) => ({
      ...current,
      remoteEnabled: false,
      tokenAccessEnabled: false,
      tokenSha256: null,
      tokenCreatedAt: null,
    }));
    return this.toConfig(next);
  }

  getPublicLink(): { linkId: null } | { linkId: string; publicVersion: string | null } {
    const settings = this.settings.getOperatorMcpSettings();
    if (settings.publicLinkId === null) return { linkId: null };
    const { publicVersion } = this.tunnelStatus.read(settings.publicEnabled, settings);
    return { linkId: settings.publicLinkId, publicVersion };
  }

  async replacePublicLink(): Promise<{ linkId: string }> {
    const linkId = createPublicLinkId();
    await this.settings.updateOperatorMcpSettings((current) => ({
      ...current,
      publicLinkId: linkId,
    }));
    return { linkId };
  }

  async removePublicLink(): Promise<OperatorMcpConfig> {
    const next = await this.settings.updateOperatorMcpSettings((current) => ({
      ...current,
      tokenAccessEnabled: false,
      publicLinkId: null,
    }));
    return this.toConfig(next);
  }

  private hasActivePublicLink(settings: OperatorMcpSettings, linkHash: string): boolean {
    const { publicEnabled, tokenAccessEnabled, publicLinkId } = settings;
    return (
      !this.isClaimed() &&
      publicEnabled &&
      tokenAccessEnabled &&
      settings.tokenSha256 !== null &&
      publicLinkId !== null &&
      isOperatorLinkHash(linkHash) &&
      timingSafeEqual(digest(publicLinkId), Buffer.from(linkHash, 'hex'))
    );
  }

  isClaimed(): boolean {
    return isClaimedHost(getEnvConfig().DEVCHAIN_HOST_ETC_DIR);
  }

  private toConfig(settings: OperatorMcpSettings): OperatorMcpConfig {
    const claimedHost = this.isClaimed();
    const publicEnabled = settings.publicEnabled && !claimedHost;
    return {
      localEnabled: settings.localEnabled,
      remoteEnabled: settings.remoteEnabled && !claimedHost,
      confirmDestructive: settings.confirmDestructive,
      codeReadingEnabled: settings.codeReadingEnabled,
      hasToken: settings.tokenSha256 !== null,
      tokenCreatedAt: settings.tokenCreatedAt,
      claimedHost,
      publicEnabled,
      tokenAccessEnabled: settings.tokenAccessEnabled && !claimedHost,
      publicStoppedAt: claimedHost ? null : settings.publicStoppedAt,
      publicAllowlist: settings.publicAllowlist,
      publicLastConnection: settings.publicLastConnection,
      hasPublicLink: settings.publicLinkId !== null,
      hasApprovedHelpers: settings.approvedHelpers.length > 0,
      ...this.tunnelStatus.read(publicEnabled, settings),
    };
  }
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function hasValidToken(
  authorization: string | null | undefined,
  tokenSha256: string | null,
): boolean {
  const token = readOperatorBearerToken(authorization);
  return (
    !!token && !!tokenSha256 && timingSafeEqual(digest(token), Buffer.from(tokenSha256, 'hex'))
  );
}

function isSameInstant(value: string | null, other: string | null): boolean {
  if (value === null || other === null) return value === other;
  return Date.parse(value) === Date.parse(other);
}

function createToken() {
  const token = `${OPERATOR_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  return {
    token,
    tokenSha256: digest(token).toString('hex'),
    tokenCreatedAt: new Date().toISOString(),
  };
}

function createPublicLinkId(): string {
  return `dcl_${randomBytes(32).toString('base64url')}`;
}

function shouldRecordConnection(
  last: OperatorMcpSettings['publicLastConnection'],
  ip: string,
  now: number,
): boolean {
  return !last || last.ip !== ip || now - Date.parse(last.at) > LAST_CONNECTION_INTERVAL_MS;
}

function checkPublicCaller(
  { publicAllowlist, tokenSha256 }: OperatorMcpSettings,
  ip: IpAddress | null,
  authorization: string | null | undefined,
): Exclude<PublicAdmission, 'disabled'> {
  if (!isIpAllowed(ip, publicAllowlist)) return 'forbidden';
  return hasValidToken(authorization, tokenSha256) ? 'admitted' : 'unauthorized';
}
