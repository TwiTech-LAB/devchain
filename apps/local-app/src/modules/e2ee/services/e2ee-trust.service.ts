import { Injectable } from '@nestjs/common';
import {
  base64ToBytes,
  bytesToBase64,
  deriveKid,
  deriveSafetyNumber,
  X25519_PUBLIC_KEY_BYTES,
  type E2eeTrustStatus,
  type E2eeVerificationMethod,
  type E2eeAdoptionMethod,
  type IncomingPeerKey,
} from '@devchain/shared';
import { NotFoundError, ValidationError, ForbiddenError } from '../../../common/errors/error-types';
import { createLogger } from '../../../common/logging/logger';
import { E2eeKeypairService } from './e2ee-keypair.service';
import {
  E2eeDeviceStoreService,
  type E2eeEnrollment,
  type E2eePeerDevice,
  type UnpairedDeviceSummary,
} from './e2ee-device-store.service';
import { normalizeDeviceLabel } from './e2ee-device-label';
import { findOlderEntryKids } from './older-device-entries';

const logger = createLogger('E2eeTrust');

/** The on-demand safety number for a paired device, plus its current trust label. */
export interface DeviceSafetyNumberResult {
  kid: string;
  /** The order-independent safety number — identical to the one the phone renders. */
  safetyNumber: string;
  trust: E2eeTrustStatus;
  verifiedVia?: E2eeVerificationMethod;
}

export interface DeviceTrustResult {
  kid: string;
  trust: E2eeTrustStatus;
  verifiedVia?: E2eeVerificationMethod;
}

/** A paired device row for the desktop "Paired devices" view — metadata only, no key
 *  material. The safety number is fetched per device on demand via `getSafetyNumber`. */
export interface PairedDeviceSummary {
  kid: string;
  label?: string;
  localAlias?: string;
  canApproveHelpers?: boolean;
  trust: E2eeTrustStatus;
  adoptedVia?: E2eeAdoptionMethod;
  verifiedVia?: E2eeVerificationMethod;
  verifiedAt?: string;
  addedAt: string;
  enrollment?: E2eeEnrollment;
  /** A newer record of the same app exists; the page shows this one apart. */
  olderEntry?: true;
}

/**
 * PC-side trust surface for the shared E2EE trust model (Task:8):
 *   - `getSafetyNumber` renders the same order-independent fingerprint the phone shows,
 *     so the user can compare both screens out-of-band (QrDisplayPanel reuse).
 *   - `verifyDevice` upgrades a device to VERIFIED after that compare succeeds.
 *   - `adoptPeerKeyTofu` is the email-TOFU adopt sink (and the seam Task:7 `946cc703`'s
 *     re-pair / rotation trigger calls) — delegates to the shared reconcile logic.
 * QR pairing already marks devices VERIFIED (Task:4); these add the email-TOFU + on-
 * demand-verify legs so BOTH paths converge on one model.
 */
@Injectable()
export class E2eeTrustService {
  constructor(
    private readonly keypair: E2eeKeypairService,
    private readonly deviceStore: E2eeDeviceStoreService,
  ) {}

  /**
   * All paired peer devices, newest first, WITHOUT key material — backs the desktop
   * "Paired devices" view. The per-device safety number is NOT included here; it is
   * computed on demand via {@link getSafetyNumber} only when the user asks to compare.
   */
  listDevices(): PairedDeviceSummary[] {
    const devices = this.deviceStore.list();
    const older = findOlderEntryKids(devices);
    return devices
      .map((d) => ({
        ...this.toSummary(d),
        ...(older.has(d.kid) && { olderEntry: true as const }),
      }))
      .sort((a, b) => b.addedAt.localeCompare(a.addedAt));
  }

  /** The phones that the user un-paired on this machine and that have no access until a scan. */
  listUnpairedDevices(): UnpairedDeviceSummary[] {
    return this.deviceStore.listUnpaired();
  }

  /** Resolve current display metadata for a decrypt-authenticated paired-device kid. */
  resolveEffectiveDeviceName(kid: string): string | undefined {
    const device = this.deviceStore.get(kid);
    if (!device) return undefined;
    return device.localAlias ?? device.label ?? 'Mobile device';
  }

  /** Rename a paired device only on this PC, or clear its local alias. */
  setLocalAlias(kid: string, localAlias: string | null): PairedDeviceSummary {
    const record = this.deviceStore.setLocalAlias(kid, localAlias);
    if (!record) throw new NotFoundError('E2EE device', kid);
    return this.toSummary(record);
  }

  setHelperApproval(kid: string, canApproveHelpers: boolean): { canApproveHelpers: boolean } {
    this.deviceStore.setHelperApproval(kid, canApproveHelpers);
    return { canApproveHelpers };
  }

  /** Compute the safety number for a paired device. Throws if the device is unknown. */
  async getSafetyNumber(kid: string): Promise<DeviceSafetyNumberResult> {
    if (!kid) throw new ValidationError('kid is required');
    const device = this.deviceStore.get(kid);
    if (!device) throw new NotFoundError('E2EE device', kid);

    let devicePub: Uint8Array;
    try {
      devicePub = base64ToBytes(device.publicKeyB64);
    } catch {
      throw new ValidationError('stored device public key is not valid base64');
    }
    if (devicePub.length !== X25519_PUBLIC_KEY_BYTES) {
      throw new ValidationError(`device public key must be ${X25519_PUBLIC_KEY_BYTES} bytes`);
    }

    const self = await this.keypair.getOrCreate();
    const safetyNumber = deriveSafetyNumber(self.publicKey, devicePub);
    return {
      kid: device.kid,
      safetyNumber,
      trust: device.trust,
      ...(device.verifiedVia !== undefined ? { verifiedVia: device.verifiedVia } : {}),
    };
  }

  /** Mark a device VERIFIED after the user confirms the safety numbers match. */
  verifyDevice(kid: string): DeviceTrustResult {
    if (!kid) throw new ValidationError('kid is required');
    const record = this.deviceStore.markVerified(kid);
    if (!record) throw new NotFoundError('E2EE device', kid);
    logger.info({ kid }, 'E2EE device verified via safety-number compare');
    return {
      kid: record.kid,
      trust: record.trust,
      ...(record.verifiedVia !== undefined ? { verifiedVia: record.verifiedVia } : {}),
    };
  }

  /**
   * Remove a device's stored public key. Idempotent: returns `removed: false` when the kid is
   * already gone. The phone comes back with its next key delivery. The un-pair by the user, which
   * is final until a scan, is `E2eePairingService.unpairByUser`.
   */
  revokeDevice(kid: string): { kid: string; removed: boolean } {
    if (!kid) throw new ValidationError('kid is required');
    const removed = this.deviceStore.revoke(kid);
    if (removed) logger.info({ kid }, 'E2EE device removed');
    return { kid, removed };
  }

  /**
   * Bind a registered notification routing kid to a paired device. The `kid` MUST come
   * from the verified crypto context (sealed envelope sender) — never from RPC params.
   * Rebinding the same device is deterministic: same kid → same stored value.
   */
  bindNotificationRoutingIdentity(
    kid: string,
    routingKid: string,
    native = false,
  ): {
    kid: string;
    routingKid: string;
    bound: boolean;
    native?: true;
  } {
    if (!kid) throw new ValidationError('kid is required');
    if (!routingKid || !/^[A-Za-z0-9_-]{43}$/.test(routingKid)) {
      throw new ValidationError('routingKid must be a 43-char base64url JWK thumbprint');
    }
    const record = this.deviceStore.setNotificationRoutingKid(kid, routingKid, native);
    if (!record) throw new NotFoundError('E2EE device', kid);
    return {
      kid: record.kid,
      routingKid,
      bound: true,
      ...(record.native === true && { native: true }),
    };
  }

  /**
   * Reconcile a relayed peer key after deriving its kid. Enrollment status comes from
   * server-side attestation verification, never caller metadata. Enforced unsigned
   * re-adoption of a known kid leaves its stored policy and metadata untouched.
   */
  adoptPeerKeyTofu(
    incoming: IncomingPeerKey,
    installId?: string,
    opts: { enrollment?: E2eeEnrollment; requireSignedEnrollment?: boolean } = {},
  ): DeviceTrustResult {
    if (!incoming?.kid || !incoming.publicKeyB64) {
      throw new ValidationError('kid and publicKeyB64 are required');
    }
    let pub: Uint8Array;
    try {
      pub = base64ToBytes(incoming.publicKeyB64);
    } catch {
      throw new ValidationError('publicKeyB64 is not valid base64');
    }
    if (pub.length !== X25519_PUBLIC_KEY_BYTES) {
      throw new ValidationError(`publicKeyB64 must decode to ${X25519_PUBLIC_KEY_BYTES} bytes`);
    }
    // Identity binding (coordinated with RE2E2): the `kid` is NOT trusted as supplied — it
    // is derived from the public key and compared. A relay/caller that substitutes a key
    // while keeping the original `kid` is rejected here, so a forged key never reaches the
    // device store. (binding `kid` into the AAD only protects in transit, not at ingestion.)
    const derivedKid = deriveKid(pub);
    if (derivedKid !== incoming.kid) {
      logger.warn(
        { suppliedKid: incoming.kid, derivedKid },
        'E2EE adopt rejected — kid does not match public key (possible substitution)',
      );
      throw new ValidationError('kid does not match public key');
    }
    const label = normalizeDeviceLabel(incoming.label);
    const normalizedIncoming: IncomingPeerKey = {
      kid: incoming.kid,
      publicKeyB64: bytesToBase64(pub),
      ...(label !== undefined ? { label } : {}),
    };
    let record: E2eePeerDevice;
    if (opts.requireSignedEnrollment && opts.enrollment !== 'signed') {
      const existing = this.deviceStore.get(incoming.kid);
      if (!existing && this.deviceStore.isUnpaired(incoming.kid)) {
        throw this.deviceStore.unpairedError(incoming.kid);
      }
      if (!existing) throw new ForbiddenError('E2EE enrollment requires a signed attestation');
      record = existing;
    } else {
      record = this.deviceStore.reconcile(normalizedIncoming, undefined, {
        installId,
        enrollment: opts.enrollment,
      });
    }
    return {
      kid: record.kid,
      trust: record.trust,
      ...(record.verifiedVia !== undefined ? { verifiedVia: record.verifiedVia } : {}),
    };
  }

  private toSummary(record: E2eePeerDevice): PairedDeviceSummary {
    return {
      kid: record.kid,
      trust: record.trust,
      addedAt: record.addedAt,
      ...(record.label !== undefined ? { label: record.label } : {}),
      ...(record.localAlias !== undefined ? { localAlias: record.localAlias } : {}),
      ...(record.canApproveHelpers === true ? { canApproveHelpers: true } : {}),
      ...(record.adoptedVia !== undefined ? { adoptedVia: record.adoptedVia } : {}),
      ...(record.verifiedVia !== undefined ? { verifiedVia: record.verifiedVia } : {}),
      ...(record.verifiedAt !== undefined ? { verifiedAt: record.verifiedAt } : {}),
      ...(record.enrollment !== undefined ? { enrollment: record.enrollment } : {}),
    };
  }
}
