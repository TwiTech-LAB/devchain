import { Injectable, Inject, OnModuleInit, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'crypto';
import { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import Database from 'better-sqlite3';
import {
  base64ToBytes,
  isE2eeVerified,
  reconcilePeerKey,
  markVerifiedViaSafetyNumber,
  type E2eeTrustStatus,
  type E2eeVerificationMethod,
  type E2eeAdoptionMethod,
  type E2eeTrustRecord,
  type IncomingPeerKey,
} from '@devchain/shared';
import { getEnvConfig } from '../../../common/config/env.config';
import { AppError, ForbiddenError, NotFoundError } from '../../../common/errors/error-types';
import { DB_CONNECTION } from '../../storage/db/db.provider';
import { getRawSqliteClient } from '../../storage/db/sqlite-raw';
import { TransactionRunner } from '../../storage/db/transaction-runner';
import { createLogger } from '../../../common/logging/logger';
import {
  PAIRED_DEVICE_WORKSPACE_ACCESS_REVOKED_EVENT,
  type PairedDeviceWorkspaceAccessRevokedEvent,
} from '../events/paired-device-workspace-access.events';
import { E2EE_PHONES_CHANGED_EVENT } from '../events/phones-changed.event';
import { isClaimedHost } from '../../remotes/host-api-key';
import {
  readRevokedDeviceKids,
  updateRevokedDeviceKids,
} from '../../storage/local/helpers/device-revocation-history';
import {
  UNPAIRED_ON_PAGE,
  isDeviceKid,
  noteScan,
  pairedAgain,
  readScanTimes,
  readUnpairedDevices,
  unpairedAt,
  writeUnpairedDevices,
  type UnpairedDevice,
} from '../../storage/local/helpers/unpaired-devices';
import { deviceUnpairedError } from './device-unpaired-error';
import { E2eeVmLinksStore, type VmUnpairState } from './e2ee-vm-links.store';
import {
  readHomePhoneLists,
  writeHomePhoneLists,
  type HomePhoneList,
  type VmPhones,
} from './home-phone-list';

const logger = createLogger('E2eeDeviceStore');

const SETTINGS_KEY = 'cloud.e2ee.devices';

/**
 * A peer device's public X25519 key plus its trust state, keyed by its `kid`. Public
 * material only — safe to store unencrypted (it is the counterpart to this PC's private
 * key). Used at ECDH/open() time to derive shared keys per recipient device; reserved
 * for the multi-device fan-out declared in `E2eeEnvelope.recipients`. Concretely the
 * PC-side persistence of the shared `E2eeTrustRecord`: QR pairing (Task:4) writes
 * `trust:'verified'`/`verifiedVia:'qr'`; email TOFU (Task:8) writes `'unverified'`.
 */
export type E2eeEnrollment = 'signed' | 'unsigned';

/** A signed enrollment is never downgraded; anything else resolves to unsigned. */
function mergeEnrollment(
  existing: E2eeEnrollment | undefined,
  incoming: E2eeEnrollment | undefined,
): E2eeEnrollment {
  return existing === 'signed' || incoming === 'signed' ? 'signed' : 'unsigned';
}

export interface E2eePeerDevice {
  /** Key id — SHA-256(peer public key) truncated; the lookup key. */
  kid: string;
  /** base64 of the raw 32-byte peer X25519 public key. */
  publicKeyB64: string;
  /** ISO timestamp the device was added (pairing time). */
  addedAt: string;
  /** Trust level for this key. Defaults to `'unverified'` when not specified. */
  trust: E2eeTrustStatus;
  /** How the key was adopted: 'qr' (auto-verified) or 'email-tofu' (trust-on-first-use). */
  adoptedVia?: E2eeAdoptionMethod;
  /** How the key was verified — present iff `trust === 'verified'`. */
  verifiedVia?: E2eeVerificationMethod;
  /** ISO timestamp the key reached `'verified'`. */
  verifiedAt?: string;
  /** Optional human label (device name); populated when known. */
  label?: string;
  /** User-chosen name stored only on this PC. Never synchronized to the peer. */
  localAlias?: string;
  /** Instance-wide helper management granted on this PC to this verified key. */
  canApproveHelpers?: boolean;
  /**
   * Stable per-install id of the mobile app that delivered this key. UNAUTHENTICATED: it only
   * groups the records of one app on the Paired devices page, and never removes a record or
   * grants anything. Absent for old apps. Never logged. Not part of the shared trust record.
   */
  installId?: string;
  /**
   * Notification routing kid (RFC 7638 JWK thumbprint, base64url) this device registered with
   * the notifications service and bound to this paired X25519 identity over the sealed lane.
   * Addressing metadata for notification delivery — never a trust or workspace-authority input.
   * Absent until the device's first sealed bind. Preserved across key-trust updates.
   */
  notificationRoutingKid?: string;
  /** The last sealed routing bind opted in to native prompt notifications. */
  native?: true;
  /** Identity-service enrollment signature status; independent of QR/safety-number trust. */
  enrollment?: E2eeEnrollment;
}

type StoredE2eeTrustRecord = E2eeTrustRecord &
  Pick<
    E2eePeerDevice,
    | 'installId'
    | 'localAlias'
    | 'notificationRoutingKid'
    | 'native'
    | 'enrollment'
    | 'canApproveHelpers'
  >;

/** A phone that the user un-paired. It has no access until a new scan. */
export interface UnpairedDeviceSummary {
  kid: string;
  name?: string;
  /** ISO time of the un-pair. */
  at: string;
  /** At Home: the VMs on which the user un-paired it too. */
  vms?: VmUnpairState[];
}

interface StoredDirectory {
  v: number;
  devices: Record<string, E2eePeerDevice>;
}

const STORE_VERSION = 1;

/**
 * Canonical RFC-4122/9562 UUID (lowercase, hyphenated, version 1–8, variant 8–b). The
 * mobile install id is minted as a canonical UUID; any other value is not stored.
 */
const CANONICAL_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isCanonicalUuid(value: unknown): value is string {
  return typeof value === 'string' && CANONICAL_UUID_RE.test(value);
}

/**
 * Whether two stored texts hold the same key. Base64 has more than one text for the same 32
 * bytes, so the bytes decide. A text that cannot be decoded matches only itself.
 */
function isSameKey(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const left = base64ToBytes(a);
    const right = base64ToBytes(b);
    return left.length === right.length && left.every((byte, i) => byte === right[i]);
  } catch {
    return false;
  }
}

/** Verified, or from a scan. A plain delivery, which the relay can invent, always notes its way. */
function isProven(device: E2eePeerDevice): boolean {
  return isE2eeVerified(device) || device.adoptedVia !== 'email-tofu';
}

/** Verified phones first, then the oldest. The kid decides between equal ones. */
function byListOrder(a: E2eePeerDevice, b: E2eePeerDevice): number {
  return (
    Number(isE2eeVerified(b)) - Number(isE2eeVerified(a)) ||
    String(a.addedAt).localeCompare(String(b.addedAt)) ||
    a.kid.localeCompare(b.kid)
  );
}

/**
 * RFC 7638 JWK thumbprint shape: base64url-unpadded, 43 chars (a 32-byte digest). A
 * routing kid that fails this shape is never persisted.
 */
const ROUTING_KID_RE = /^[A-Za-z0-9_-]{43}$/;

function isRoutingKid(value: unknown): value is string {
  return typeof value === 'string' && ROUTING_KID_RE.test(value);
}

/**
 * PC-side directory of peer (mobile / other) device public X25519 keys, keyed by the
 * device `kid`. Reserved for multi-device: `seal()` (Phase 2+) wraps a message key per
 * recipient `kid`; `open()` looks the sender's key up here. Add on pairing, revoke on
 * unpair. Public material only — stored as a JSON blob in the settings table (no
 * encryption needed; these keys are intentionally shareable).
 *
 * It is also the one place that enforces an un-pair by the user: {@link load} hides such a
 * phone from every reader, and {@link reconcile} refuses its key. Only a scan ends it.
 */
@Injectable()
export class E2eeDeviceStoreService implements OnModuleInit {
  private sqlite: Database.Database;
  private readonly transactionRunner: TransactionRunner;

  constructor(
    @Inject(DB_CONNECTION) private readonly db: BetterSQLite3Database,
    @Optional() private readonly eventEmitter?: EventEmitter2,
    /** Nest always injects it. Only a spec without VMs leaves it out. */
    private readonly vmLinks?: E2eeVmLinksStore,
  ) {
    this.sqlite = getRawSqliteClient(this.db);
    this.transactionRunner = new TransactionRunner(this.sqlite);
  }

  onModuleInit(): void {
    try {
      this.transactionRunner.runImmediate(() => this.removeFinishedUnpairs());
    } catch (err) {
      // Each write does it again, and the readers do not need it.
      logger.warn({ err }, 'Failed to remove finished un-pairs at the start');
    }
  }

  /**
   * Add or update a peer device's public key + trust state. Returns the stored record.
   * `trust` defaults to `'unverified'`; `verifiedVia`/`verifiedAt` are persisted only
   * when supplied (the QR path passes `'verified'`/`'qr'`). With `preserveVerified`, a
   * verified record of this kid stays as it is, except for the text of the same key.
   */
  add(
    device: Omit<E2eePeerDevice, 'addedAt' | 'trust' | 'localAlias' | 'canApproveHelpers'> & {
      addedAt?: string;
      trust?: E2eeTrustStatus;
    },
    opts: { preserveVerified?: boolean } = {},
  ): E2eePeerDevice {
    const incoming: E2eePeerDevice = {
      kid: device.kid,
      publicKeyB64: device.publicKeyB64,
      addedAt: device.addedAt ?? new Date().toISOString(),
      trust: device.trust ?? 'unverified',
      ...(device.adoptedVia !== undefined ? { adoptedVia: device.adoptedVia } : {}),
      ...(device.verifiedVia !== undefined ? { verifiedVia: device.verifiedVia } : {}),
      ...(device.verifiedAt !== undefined ? { verifiedAt: device.verifiedAt } : {}),
      ...(device.label !== undefined ? { label: device.label } : {}),
      // Persist installId only when it is a canonical UUID (validate BEFORE storing).
      ...(isCanonicalUuid(device.installId) ? { installId: device.installId } : {}),
    };
    const record = this.transactionRunner.runImmediate(() => {
      this.removeFinishedUnpairs();
      const dir = this.load();
      const existing = dir.devices[incoming.kid];
      const endsUnpair = this.endUnpair(incoming.kid);
      if (this.isVm()) noteScan(this.sqlite, incoming.kid, new Date().toISOString());
      const sameKey =
        existing !== undefined && isSameKey(existing.publicKeyB64, incoming.publicKeyB64);
      if (opts.preserveVerified && existing && isE2eeVerified(existing)) {
        if (sameKey && existing.publicKeyB64 !== incoming.publicKeyB64) {
          existing.publicKeyB64 = incoming.publicKeyB64;
          this.save(dir);
        }
        return existing;
      }
      const record = incoming;
      record.enrollment = mergeEnrollment(existing?.enrollment, device.enrollment);
      if (existing?.localAlias !== undefined) record.localAlias = existing.localAlias;
      if (existing?.canApproveHelpers === true && sameKey && isE2eeVerified(record)) {
        record.canApproveHelpers = true;
      }
      if (existing?.notificationRoutingKid !== undefined) {
        record.notificationRoutingKid = existing.notificationRoutingKid;
        if (existing.native === true) record.native = true;
      }
      // Connect can deliver grants before the public key; only a revoked pairing resets them.
      if (!existing && (endsUnpair || readRevokedDeviceKids(this.sqlite).includes(record.kid))) {
        this.deleteWorkspaceGrants(record.kid);
      }
      dir.devices[record.kid] = record;
      updateRevokedDeviceKids(this.sqlite, [], record.kid);
      this.save(dir);
      return record;
    });
    logger.info({ kid: record.kid, trust: record.trust }, 'Peer E2EE device public key added');
    this.emitPhonesChanged();
    return record;
  }

  /**
   * Trust-on-first-use adopt + key-change revert for a relayed peer key — the email-TOFU
   * sink (Task:8) and the seam the re-pair / rotation TRIGGER (Task:7 `946cc703`) calls.
   * Delegates to the shared `reconcilePeerKey` so PC + mobile share ONE trust model: a
   * new key adopts as `'unverified'`/`'email-tofu'`; an unchanged key is preserved
   * (keeps a prior `'verified'`); a CHANGED key silently reverts to `'unverified'`
   * (verification dropped — never auto-trust a rotated key). Returns the stored record.
   *
   * The delivery is not authenticated, so it never changes a saved name, and it sets the
   * installId only on a record that has none and is not verified. A relay could otherwise
   * rename a phone, or group a verified phone under another one. It also never ends an un-pair
   * by the user: it throws {@link deviceUnpairedError} and writes nothing.
   */
  reconcile(
    incoming: IncomingPeerKey,
    now: string = new Date().toISOString(),
    opts: {
      installId?: string;
      enrollment?: E2eeEnrollment;
    } = {},
  ): E2eePeerDevice {
    let isNew = false;
    const record = this.transactionRunner.runImmediate(() => {
      this.removeFinishedUnpairs();
      const unpaired = readUnpairedDevices(this.sqlite).get(incoming.kid);
      if (unpaired) throw deviceUnpairedError(unpaired);
      const dir = this.load();
      const existing = dir.devices[incoming.kid] ?? null;
      let prior =
        existing ??
        Object.values(dir.devices).find((d) => d.publicKeyB64 === incoming.publicKeyB64) ??
        null;
      let delivered = incoming;
      if (prior && isSameKey(prior.publicKeyB64, incoming.publicKeyB64)) {
        prior = { ...prior, publicKeyB64: incoming.publicKeyB64 };
        if (prior.label !== undefined) {
          delivered = { kid: incoming.kid, publicKeyB64: incoming.publicKeyB64 };
        }
      }
      const reconciled = reconcilePeerKey(prior, delivered, now) as StoredE2eeTrustRecord;
      const next = this.toDevice(reconciled);
      next.enrollment = mergeEnrollment(existing?.enrollment, opts.enrollment);
      const mayGroup = !existing || (existing.installId === undefined && !isE2eeVerified(existing));
      if (mayGroup && isCanonicalUuid(opts.installId)) next.installId = opts.installId;
      if (!existing && readRevokedDeviceKids(this.sqlite).includes(next.kid)) {
        this.deleteWorkspaceGrants(next.kid);
      }
      isNew = !existing;
      dir.devices[next.kid] = next;
      updateRevokedDeviceKids(this.sqlite, [], next.kid);
      this.save(dir);
      return next;
    });
    if (isNew) this.emitPhonesChanged();
    logger.info(
      { kid: record.kid, trust: record.trust, adoptedVia: record.adoptedVia },
      'Peer E2EE device reconciled (TOFU adopt / rotation)',
    );
    return record;
  }

  /**
   * Mark a known device VERIFIED after a successful out-of-band safety-number compare
   * (Task:8 on-demand verification). Returns the updated record, or `null` if unknown.
   */
  markVerified(kid: string, now: string = new Date().toISOString()): E2eePeerDevice | null {
    const record = this.transactionRunner.runImmediate(() => {
      this.removeFinishedUnpairs();
      const dir = this.load();
      const existing = dir.devices[kid];
      if (!existing) return null;
      dir.devices[kid] = this.toDevice(
        markVerifiedViaSafetyNumber(existing, now) as StoredE2eeTrustRecord,
      );
      this.save(dir);
      return dir.devices[kid];
    });
    if (record) logger.info({ kid }, 'Peer E2EE device marked VERIFIED via safety-number');
    return record;
  }

  /**
   * Project a shared `E2eeTrustRecord` onto the persisted device shape (drop undefineds).
   * Same-key reconciliation and verification preserve PC-local metadata beside the shared
   * record; projection must retain it, including the independent enrollment status.
   */
  private toDevice(rec: StoredE2eeTrustRecord): E2eePeerDevice {
    return {
      kid: rec.kid,
      publicKeyB64: rec.publicKeyB64,
      addedAt: rec.addedAt,
      trust: rec.trust,
      ...(rec.adoptedVia !== undefined ? { adoptedVia: rec.adoptedVia } : {}),
      ...(rec.verifiedVia !== undefined ? { verifiedVia: rec.verifiedVia } : {}),
      ...(rec.verifiedAt !== undefined ? { verifiedAt: rec.verifiedAt } : {}),
      ...(rec.label !== undefined ? { label: rec.label } : {}),
      ...(rec.localAlias !== undefined ? { localAlias: rec.localAlias } : {}),
      ...(rec.canApproveHelpers === true && isE2eeVerified(rec) ? { canApproveHelpers: true } : {}),
      ...(rec.installId !== undefined ? { installId: rec.installId } : {}),
      ...(rec.native === true && { native: true }),
      ...(rec.notificationRoutingKid !== undefined
        ? { notificationRoutingKid: rec.notificationRoutingKid }
        : {}),
      ...(rec.enrollment !== undefined ? { enrollment: rec.enrollment } : {}),
    };
  }

  /** Look up a peer device by `kid`. `null` if unknown (e.g. wiped, never paired). */
  get(kid: string): E2eePeerDevice | null {
    return this.load().devices[kid] ?? null;
  }

  setHelperApproval(kid: string, canApproveHelpers: boolean): void {
    this.transactionRunner.runImmediate(() => {
      const dir = this.load();
      const device = dir.devices[kid];
      if (!device) throw new NotFoundError('E2EE device', kid);
      if (!isE2eeVerified(device)) {
        throw new ForbiddenError('Verify this device before changing helper approval.');
      }
      if ((device.canApproveHelpers === true) === canApproveHelpers) return;
      if (canApproveHelpers) device.canApproveHelpers = true;
      else delete device.canApproveHelpers;
      this.save(dir);
    });
  }

  /** Set or clear the local-only alias for a known device. */
  setLocalAlias(kid: string, localAlias: string | null): E2eePeerDevice | null {
    return this.transactionRunner.runImmediate(() => {
      const dir = this.load();
      const existing = dir.devices[kid];
      if (!existing) return null;
      if (localAlias === null) delete existing.localAlias;
      else existing.localAlias = localAlias;
      this.save(dir);
      return existing;
    });
  }

  /**
   * Bind a notification routing kid to a known paired device. Idempotent: rebinding the
   * same kid is a no-op write; binding a new kid overwrites the old one (one routing
   * identity per paired device). Returns the updated record, or `null` if the device is
   * unknown or the routing kid is malformed.
   */
  setNotificationRoutingKid(
    kid: string,
    routingKid: string,
    native = false,
  ): E2eePeerDevice | null {
    if (!isRoutingKid(routingKid)) return null;
    const record = this.transactionRunner.runImmediate(() => {
      const dir = this.load();
      const existing = dir.devices[kid];
      if (!existing) return null;
      existing.notificationRoutingKid = routingKid;
      if (native) existing.native = true;
      else delete existing.native;
      this.save(dir);
      return existing;
    });
    if (record) logger.info({ kid }, 'Notification routing kid bound to paired device');
    return record;
  }

  /**
   * Remove a peer device's public key. No-op if unknown. The phone can come back by itself: a
   * message from outside can cause this, so it is never an un-pair by the user.
   */
  revoke(kid: string): boolean {
    const removed = this.transactionRunner.runImmediate(() => {
      this.removeFinishedUnpairs();
      const dir = this.load();
      if (!dir.devices[kid]) return false;
      delete dir.devices[kid];
      this.deleteWorkspaceGrants(kid);
      updateRevokedDeviceKids(this.sqlite, [kid]);
      this.save(dir);
      return true;
    });
    if (!removed) return false;
    this.emitDeviceRevocation(kid);
    logger.info({ kid }, 'Peer E2EE device public key revoked');
    return true;
  }

  /**
   * The user un-pairs a phone on the page of this machine, and at Home also on the VMs in
   * `remoteIds`. Only a new scan brings it back. The entry is written also if the record is already
   * gone, because the phone would otherwise come back although the user confirmed. Returns whether
   * a record was removed.
   */
  unpairByUser(
    kid: string,
    now: string = new Date().toISOString(),
    remoteIds: readonly string[] = [],
  ): boolean {
    const removed = this.transactionRunner.runImmediate(() => {
      this.removeFinishedUnpairs();
      const dir = this.load();
      const unpaired = readUnpairedDevices(this.sqlite);
      // A VM ends each un-pair up to `endedAt`, so this one must be later, also if the clock went
      // back. The same for an un-pair before it.
      const before = unpaired.get(kid)?.by[UNPAIRED_ON_PAGE];
      const at = laterThan(before, laterThan(this.vmLinks?.endedAt(kid), now));
      const removed = this.removeUnpaired(dir, unpaired, kid, UNPAIRED_ON_PAGE, at);
      if (remoteIds.length > 0) {
        if (!this.vmLinks) throw new Error('The VM links are not available');
        this.vmLinks.addUnpair(kid, at, remoteIds);
      }
      writeUnpairedDevices(this.sqlite, unpaired);
      this.save(dir);
      return removed;
    });
    this.emitDeviceRevocation(kid);
    this.emitPhonesChanged();
    logger.info({ kid, removed }, 'Phone un-paired by the user');
    return removed;
  }

  /**
   * On a VM: takes the list of a Home. It removes only the phones that the user un-paired, and it
   * ends an un-pair of this Home that is over. It never adds a phone or a right. Returns the
   * un-paired kids.
   */
  applyHomeList(list: HomePhoneList): string[] {
    const { applied, removed } = this.transactionRunner.runImmediate(() => {
      this.removeFinishedUnpairs();
      const lists = readHomePhoneLists(this.sqlite);
      const saved = lists.get(list.homeId);
      const revision = saved?.revision ?? 0;
      if (list.revision <= revision) {
        throw new AppError(
          'The VM already has a newer list of phones.',
          'PHONE_LIST_REVISION',
          409,
          { revision },
        );
      }

      const dir = this.load();
      const records = this.readDirectory().devices;
      const scannedAt = readScanTimes(this.sqlite);
      const unpaired = readUnpairedDevices(this.sqlite);
      const applied: string[] = [];
      const removed: string[] = [];
      let changed = false;
      for (const [source, items, savedItems] of [
        [list.homeId, list.unpaired, saved?.unpaired],
        [UNPAIRED_ON_PAGE, list.pageUnpaired, saved?.pageUnpaired],
      ] as const) {
        for (const item of items) {
          // A repeated item must not end a scan that came after it.
          if (savedItems?.some(({ kid, at }) => kid === item.kid && at === item.at)) continue;
          const scan = scannedAt.get(item.kid);
          if (
            pairedAgain({ by: { [source]: item.at } }, records[item.kid]) ||
            (scan !== undefined && Date.parse(scan) > Date.parse(item.at))
          ) {
            continue;
          }
          const name = 'name' in item ? item.name : undefined;
          if (this.removeUnpaired(dir, unpaired, item.kid, source, item.at, name)) {
            removed.push(item.kid);
          }
          applied.push(item.kid);
          changed = true;
        }
      }
      if (endHomeUnpairs(unpaired, list)) changed = true;

      if (changed) {
        writeUnpairedDevices(this.sqlite, unpaired);
        this.save(dir);
      }
      writeHomePhoneLists(this.sqlite, lists.set(list.homeId, list));
      return { applied, removed };
    });
    for (const kid of removed) this.emitDeviceRevocation(kid);
    if (applied.length > 0) {
      logger.info({ count: applied.length }, 'Phones un-paired by the user at Home');
    }
    return applied;
  }

  /** What a VM answers to a Home that asks for its phones. */
  phonesForHome(homeId: string): Pick<VmPhones, 'revision' | 'digest' | 'phones' | 'unpaired'> {
    const list = readHomePhoneLists(this.sqlite).get(homeId);
    const { devices } = this.readDirectory();
    return {
      revision: list?.revision ?? 0,
      digest: list?.digest ?? null,
      phones: this.list()
        .filter(({ kid }) => isDeviceKid(kid))
        .sort(byListOrder)
        .map((device) => ({
          ...withName({ kid: device.kid }, device.localAlias ?? device.label),
          ...(isProven(device) && { proven: true as const }),
        })),
      unpaired: this.unpairsInForce(devices).flatMap(([kid, entry]) => {
        const at = entry.by[UNPAIRED_ON_PAGE];
        if (at === undefined) return [];
        return [withName({ kid, at: new Date(at).toISOString() }, entry.name)];
      }),
    };
  }

  /**
   * At Home: the phones that have access, verified first and then the oldest, or null if the saved
   * directory cannot be read. An empty answer instead would tell the VMs that no phone is paired.
   */
  readPairedPhones(): Array<{ kid: string; verified: boolean }> | null {
    const row = this.readDirectoryRow();
    if (row === undefined) return [];
    if (!parseDirectory(row)) return null;
    return Object.entries(this.load().devices)
      .filter(([kid]) => isDeviceKid(kid))
      .map(([kid, device]) => ({ ...device, kid }))
      .sort(byListOrder)
      .map((device) => ({ kid: device.kid, verified: isE2eeVerified(device) }));
  }

  /** At Home: the un-pair on the VMs is over if this machine accepts the phone again. */
  endUnpairIfPaired(kid: string): void {
    this.transactionRunner.runImmediate(() => {
      this.removeFinishedUnpairs();
      if (this.load().devices[kid]) this.vmLinks?.endUnpair(kid);
    });
  }

  /** The refusal for an un-paired phone, with the text for the machine that can pair it again. */
  unpairedError(kid: string): AppError {
    return deviceUnpairedError(readUnpairedDevices(this.sqlite).get(kid));
  }

  /** The un-pair came only from Home, so one scan at Home ends it. */
  isUnpairedByHomeOnly(kid: string): boolean {
    const entry = readUnpairedDevices(this.sqlite).get(kid);
    return entry !== undefined && !(UNPAIRED_ON_PAGE in entry.by);
  }

  isUnpaired(kid: string): boolean {
    const entry = readUnpairedDevices(this.sqlite).get(kid);
    return entry !== undefined && !pairedAgain(entry, this.readDirectory().devices[kid]);
  }

  /** Newest first. */
  listUnpaired(): UnpairedDeviceSummary[] {
    const { devices } = this.readDirectory();
    const vms = this.isVm() ? undefined : this.vmLinks?.unpairStates();
    return this.unpairsInForce(devices)
      .map(([kid, entry]) => ({
        kid,
        ...(entry.name !== undefined ? { name: entry.name } : {}),
        at: unpairedAt(entry),
        ...(vms?.has(kid) && { vms: vms.get(kid) }),
      }))
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  }

  /**
   * An entry that stays after the user paired the phone again would become active when the record
   * goes away later, for example by a repeated `e2ee.revokeDeviceKey`. The caller owns the
   * transaction.
   */
  private removeFinishedUnpairs(): void {
    const unpaired = readUnpairedDevices(this.sqlite);
    if (unpaired.size === 0) return;
    const { devices } = this.readDirectory();
    const finished = [...unpaired].filter(([kid, entry]) => pairedAgain(entry, devices[kid]));
    if (finished.length === 0) return;
    for (const [kid, entry] of finished) {
      unpaired.delete(kid);
      this.endOnVms(kid, entry);
    }
    writeUnpairedDevices(this.sqlite, unpaired);
  }

  /** A valid scan ends the un-pair. Returns whether there was one. The caller owns the transaction. */
  private endUnpair(kid: string): boolean {
    const unpaired = readUnpairedDevices(this.sqlite);
    const entry = unpaired.get(kid);
    if (!entry) return false;
    unpaired.delete(kid);
    writeUnpairedDevices(this.sqlite, unpaired);
    this.endOnVms(kid, entry);
    return true;
  }

  private endOnVms(kid: string, entry: UnpairedDevice): void {
    if (!this.isVm()) this.vmLinks?.endUnpair(kid, unpairedAt(entry));
  }

  /**
   * Removes the record and the rights of a phone, and notes who un-paired it. The caller owns the
   * transaction and saves `dir` and `unpaired`. Returns whether a record was removed.
   */
  private removeUnpaired(
    dir: StoredDirectory,
    unpaired: Map<string, UnpairedDevice>,
    kid: string,
    source: string,
    at: string,
    knownName?: string,
  ): boolean {
    const device = dir.devices[kid];
    const previous = unpaired.get(kid);
    const name = device?.localAlias ?? device?.label ?? previous?.name ?? knownName;
    const onPage = previous?.by[UNPAIRED_ON_PAGE];
    const keep = source === UNPAIRED_ON_PAGE && onPage && Date.parse(onPage) > Date.parse(at);
    unpaired.set(kid, {
      by: { ...previous?.by, [source]: keep ? onPage : at },
      ...(name !== undefined ? { name } : {}),
    });
    delete dir.devices[kid];
    this.deleteWorkspaceGrants(kid);
    updateRevokedDeviceKids(this.sqlite, [kid]);
    return device !== undefined;
  }

  /** List all known peer devices. */
  list(): E2eePeerDevice[] {
    return Object.values(this.load().devices);
  }

  /** The phones that have access. A phone that the user un-paired does not exist for a reader. */
  private load(): StoredDirectory {
    const dir = this.readDirectory();
    for (const [kid] of this.unpairsInForce(dir.devices)) delete dir.devices[kid];
    return dir;
  }

  private unpairsInForce(devices: StoredDirectory['devices']): Array<[string, UnpairedDevice]> {
    return [...readUnpairedDevices(this.sqlite)].filter(
      ([kid, entry]) => !pairedAgain(entry, devices[kid]),
    );
  }

  /** Every saved record. After an older version ran here, that can include un-paired phones. */
  private readDirectory(): StoredDirectory {
    const row = this.readDirectoryRow();
    if (row === undefined) return { v: STORE_VERSION, devices: {} };
    const parsed = parseDirectory(row);
    if (!parsed) {
      logger.warn('E2EE device directory cannot be read — resetting');
      return { v: STORE_VERSION, devices: {} };
    }
    // Normalize records persisted before the trust field existed (Task:3): an absent
    // trust level is treated as 'unverified' (never silently 'verified').
    for (const rec of Object.values(parsed.devices)) {
      if (rec && typeof rec === 'object' && rec.trust === undefined) {
        rec.trust = 'unverified';
      }
    }
    return parsed;
  }

  private readDirectoryRow(): string | undefined {
    const row = this.sqlite
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(SETTINGS_KEY) as { value: string } | undefined;
    return row?.value;
  }

  private isVm(): boolean {
    return isClaimedHost(getEnvConfig().DEVCHAIN_HOST_ETC_DIR);
  }

  private save(dir: StoredDirectory): void {
    const now = new Date().toISOString();
    this.sqlite
      .prepare(
        `INSERT INTO settings (id, key, value, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(randomUUID(), SETTINGS_KEY, JSON.stringify(dir), now, now);
  }

  private deleteWorkspaceGrants(kid: string): void {
    this.sqlite.prepare('DELETE FROM paired_device_workspace_grants WHERE device_kid = ?').run(kid);
  }

  private emitDeviceRevocation(deviceKid: string): void {
    const event: PairedDeviceWorkspaceAccessRevokedEvent = {
      deviceKid,
      reason: 'device-revoked',
    };
    this.eventEmitter?.emit(PAIRED_DEVICE_WORKSPACE_ACCESS_REVOKED_EVENT, event);
  }

  private emitPhonesChanged(): void {
    this.eventEmitter?.emit(E2EE_PHONES_CHANGED_EVENT);
  }
}

function parseDirectory(row: string): StoredDirectory | undefined {
  try {
    const parsed = JSON.parse(row) as StoredDirectory | null;
    const devices: unknown = parsed?.devices;
    const isValid = typeof devices === 'object' && devices !== null && !Array.isArray(devices);
    return parsed?.v === STORE_VERSION && isValid ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function withName<T extends object>(value: T, name: string | undefined): T & { name?: string } {
  return { ...value, ...(name !== undefined && { name }) };
}

/** `now`, or 1 ms after `earlier` if the clock went back. */
function laterThan(earlier: string | undefined, now: string): string {
  if (earlier === undefined || Date.parse(now) > Date.parse(earlier)) return now;
  return new Date(Date.parse(earlier) + 1).toISOString();
}

/** Ends the un-pairs of this Home that it names as over. Other sources of an un-pair stay. */
function endHomeUnpairs(unpaired: Map<string, UnpairedDevice>, list: HomePhoneList): boolean {
  const stillUnpaired = new Set(list.unpaired.map(({ kid }) => kid));
  const paired = new Set(list.phones.filter((kid) => !stillUnpaired.has(kid)));
  const endedAt = new Map(list.ended.map(({ kid, at }) => [kid, Date.parse(at)]));
  let changed = false;
  for (const [kid, entry] of unpaired) {
    const at = entry.by[list.homeId];
    if (at === undefined) continue;
    if (!paired.has(kid) && !((endedAt.get(kid) ?? -Infinity) >= Date.parse(at))) continue;
    delete entry.by[list.homeId];
    if (Object.keys(entry.by).length === 0) unpaired.delete(kid);
    changed = true;
  }
  return changed;
}
