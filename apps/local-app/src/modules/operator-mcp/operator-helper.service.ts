import {
  base64UrlToBytes,
  buildOperatorEnrollTranscript,
  bytesToBase64Url,
  createOperatorEnvelopeService,
  deriveSafetyNumber,
  encodeOperatorHelperOffer,
  isBase64UrlBytes,
  isRepeatSafeOperatorMessage,
  OPERATOR_DISCOVERY_METHODS,
  OPERATOR_HELPER_OFFER_VERSION,
  OPERATOR_HOME_RECIPIENT,
  OPERATOR_UNKNOWN_HELPER,
  OperatorReplayChecker,
  operatorAnswerContext,
  operatorRequestContext,
  PAIRING_MAC_BYTES,
  PAIRING_SECRET_BYTES,
  readOperatorEnrollPublicKey,
  verifyPairingMac,
  type CryptoEnvelopeService,
  type OperatorCallAnswer,
  type OperatorCallPlaintext,
  type OperatorFallbackContext,
  type OperatorHelperStateAnswer,
  type OperatorSealedRequest,
  type OperatorSealedRefusal,
  type OperatorVmDirectory,
  type TunnelOperatorSealedAnswerFrame,
} from '@devchain/shared';
import { ConflictException, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';
import { AppError } from '../../common/errors/error-types';
import { createLogger } from '../../common/logging/logger';
import { E2eeKeypairService } from '../e2ee/services/e2ee-keypair.service';
import type { PendingOperatorHelper } from '../events/catalog/operator.helper';
import { EventsService } from '../events/services/events.service';
import {
  OperatorHelperLabelSchema,
  type ApprovedOperatorHelper,
  type OperatorHelperApproval,
} from '../settings/operator-helper-settings';
import {
  codeReadingFromWire,
  findApprovedOperatorHelper,
} from '../settings/operator-public-settings';
import { SettingsService } from '../settings/services/settings.service';
import {
  buildForwardedOperatorRequest,
  isOperatorRead,
  OperatorMcpRequestHandler,
} from './operator-mcp-request-handler';
import { buildHelperInstallBlock } from './operator-helper-install-block';
import { OperatorMcpTunnelStatus } from './operator-mcp-tunnel-status';
import type { OperatorCaller } from './operator-mcp.service';
import type { OperatorHeldAccess } from './operator-workspace-resources';
import { OperatorPublicLinkService } from './operator-public-link.service';

const logger = createLogger('OperatorHelper');
const OFFER_TTL_MS = 15 * 60_000;
const PENDING_TTL_MS = 24 * 60 * 60_000;
const LAST_SEEN_INTERVAL_MS = 60_000;

const statusSchema = z.object({ ts: z.number().int().safe().nonnegative() }).strict();
const callSchema = statusSchema
  .extend({
    headers: z.record(z.string()),
    body: z.unknown(),
  })
  .refine((value): value is OperatorCallPlaintext => Object.hasOwn(value, 'body'));
const enrollSchema = statusSchema.extend({
  offerId: z.string().uuid(),
  mac: z.string().refine((value) => isBase64UrlBytes(value, PAIRING_MAC_BYTES)),
  label: OperatorHelperLabelSchema,
});

type HelperState = Pick<OperatorHelperStateAnswer, 'state' | 'safetyCode'>;
type OperatorHelperIdentity = HelperState & { publicKey: string };

type Offer = {
  instanceId: string;
  secret: Uint8Array;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  kid?: string;
};

type PendingEntry = {
  request: PendingOperatorHelper;
  claimed: boolean;
  denied: boolean;
};

type EnrollmentResult =
  | HelperState
  | { code: Extract<OperatorSealedRefusal['code'], 'OFFER_USED' | 'OFFER_EXPIRED'> };
type CallResponse = Omit<OperatorCallAnswer, 'serverTime' | 'dirVersion'>;

type SealedReply = Pick<TunnelOperatorSealedAnswerFrame, 'status' | 'body'>;

function allowsOperatorCall(identity: OperatorHelperIdentity): boolean {
  return identity.state === 'approved' || identity.state === 'pending';
}

function allowsPendingMessage(body: unknown): boolean {
  if (!isRepeatSafeOperatorMessage(body)) return false;
  const { method } = body;
  return OPERATOR_DISCOVERY_METHODS.includes(method) || method.startsWith('notifications/');
}

@Injectable()
export class OperatorHelperService implements OnModuleDestroy {
  private readonly offers = new Map<string, Offer>();
  private readonly pending = new Map<string, PendingEntry>();
  private replay?: OperatorReplayChecker;

  constructor(
    private readonly settings: SettingsService,
    private readonly tunnel: OperatorMcpTunnelStatus,
    private readonly keypair: E2eeKeypairService,
    private readonly events: EventsService,
    private readonly handler: OperatorMcpRequestHandler,
    private readonly publicLink: OperatorPublicLinkService,
  ) {}

  onModuleDestroy(): void {
    for (const [offerId, offer] of this.offers) this.dropOffer(offerId, offer);
  }

  async createOffer(): Promise<{ offer: string; expiresAt: number }> {
    this.requireOfferEndpoint();
    const home = await this.keypair.getOrCreate();
    const endpoint = this.requireOfferEndpoint();
    const secret = randomBytes(PAIRING_SECRET_BYTES);
    const offerId = randomUUID();
    const offer = encodeOperatorHelperOffer({
      v: OPERATOR_HELPER_OFFER_VERSION,
      ...endpoint,
      homePublicKey: bytesToBase64Url(home.publicKey),
      offerId,
      secret: bytesToBase64Url(secret),
    });
    const expiresAt = Date.now() + OFFER_TTL_MS;
    const timer = setTimeout(() => {
      const entry = this.offers.get(offerId);
      if (entry) this.dropOffer(offerId, entry);
    }, OFFER_TTL_MS);
    timer.unref();
    this.offers.set(offerId, { instanceId: endpoint.instanceId, secret, expiresAt, timer });
    return { offer, expiresAt };
  }

  async createSetup(): Promise<{ offer: string; expiresAt: number; installBlock: string }> {
    const setup = await this.createOffer();
    return { ...setup, installBlock: buildHelperInstallBlock(setup.offer) };
  }

  listApproved(): ApprovedOperatorHelper[] {
    return this.settings.getOperatorMcpSettings().approvedHelpers;
  }

  listPending(): PendingOperatorHelper[] {
    const now = Date.now();
    this.prunePending(now);
    return [...this.pending.values()]
      .filter(({ request, claimed, denied }) => !claimed && !denied && request.expiresAt > now)
      .map(({ request }) => request);
  }

  async decide(pendingId: string, state: 'approved' | 'denied'): Promise<void> {
    const entry = this.listPending().find((request) => request.pendingId === pendingId);
    const pending = entry && this.pending.get(entry.kid);
    if (!pending) {
      throw new AppError(
        'This helper request is no longer pending.',
        'OPERATOR_HELPER_NOT_PENDING',
        409,
        { status: 409 },
      );
    }
    pending.claimed = true;
    const { kid, publicKey, label, createdAt } = pending.request;
    try {
      if (state === 'approved') {
        await this.settings.updateOperatorMcpSettings((current) => {
          const previous =
            current.approvedHelpers.find((helper) => helper.kid === kid) ??
            current.revokedHelpers.find((helper) => helper.kid === kid);
          const now = Date.now();
          // A revoke uses this timestamp as the approval's identity across clock changes.
          const approvedAt = new Date(
            previous?.approvedAt ? Math.max(now, Date.parse(previous.approvedAt) + 1) : now,
          ).toISOString();
          return {
            ...current,
            approvedHelpers: [
              ...current.approvedHelpers.filter((helper) => helper.kid !== kid),
              { kid, publicKey, label, approvedAt, lastSeenAt: new Date(createdAt).toISOString() },
            ],
            revokedHelpers: current.revokedHelpers.filter((helper) => helper.kid !== kid),
          };
        });
        this.pending.delete(kid);
      } else {
        pending.denied = true;
      }
    } finally {
      pending.claimed = false;
    }
    this.events.publishHint('operator.helper.resolved', { pendingId, kid, state });
  }

  async revoke({ kid, approvedAt }: OperatorHelperApproval): Promise<void> {
    await this.settings.updateOperatorMcpSettings((current) => {
      const helper = current.approvedHelpers.find((entry) => entry.kid === kid);
      if (!helper || helper.approvedAt !== approvedAt) {
        throw new AppError(
          'This helper approval changed. Review the current list.',
          'OPERATOR_HELPER_NOT_APPROVED',
          409,
          { status: 409 },
        );
      }
      return {
        ...current,
        approvedHelpers: current.approvedHelpers.filter((entry) => entry.kid !== kid),
        revokedHelpers: [
          ...current.revokedHelpers,
          { kid, publicKey: helper.publicKey, approvedAt },
        ],
      };
    });
    this.events.publishHint('operator.helper.revoked', { kid });
  }

  private getHelperIdentity(kid: string): OperatorHelperIdentity | null {
    const { approvedHelpers, revokedHelpers } = this.settings.getOperatorMcpSettings();
    const approved = approvedHelpers.find((helper) => helper.kid === kid);
    if (approved) return { state: 'approved', publicKey: approved.publicKey };

    const now = Date.now();
    this.prunePending(now);
    const entry = this.pending.get(kid);
    if (entry) {
      const { publicKey, safetyCode, expiresAt } = entry.request;
      if (entry.denied) return { state: 'denied', publicKey };
      if (expiresAt > now || entry.claimed) return { state: 'pending', publicKey, safetyCode };
      return { state: 'expired', publicKey };
    }

    const revoked = revokedHelpers.find((helper) => helper.kid === kid);
    return revoked ? { state: 'revoked', publicKey: revoked.publicKey } : null;
  }

  private async recordLastSeen(kid: string): Promise<void> {
    const now = Date.now();
    const isDue = (helper: ApprovedOperatorHelper) =>
      helper.kid === kid && now - Date.parse(helper.lastSeenAt) >= LAST_SEEN_INTERVAL_MS;
    if (!this.listApproved().some(isDue)) return;
    await this.settings.updateOperatorMcpSettings((current) => {
      if (!current.publicEnabled) return current;
      const index = current.approvedHelpers.findIndex(isDue);
      if (index === -1) return current;
      const approvedHelpers = [...current.approvedHelpers];
      approvedHelpers[index] = {
        ...approvedHelpers[index],
        lastSeenAt: new Date(now).toISOString(),
      };
      return { ...current, approvedHelpers };
    });
  }

  private async checkReplay(rid: string, ts: number) {
    this.replay ??= new OperatorReplayChecker({
      cutoffStore: {
        read: () => this.settings.getOperatorReplayCutoff(),
        raise: (value) => this.settings.raiseOperatorReplayCutoff(value),
      },
    });
    return this.replay.checkAndRecord(rid, ts);
  }

  async handleSealed(
    request: OperatorSealedRequest,
    instanceId: string,
    clientIp: string | null,
    // The bridge has no accepted approval for this key ID. A local approval is not enough yet.
    waits: () => boolean,
    held: () => OperatorHeldAccess,
    fallback?: OperatorFallbackContext,
  ): Promise<SealedReply> {
    const { op, helperKid } = request;
    let identity: OperatorHelperIdentity | null;
    if (fallback) {
      const vmSettings = this.getVmCallSettings(request, fallback.version);
      if (!vmSettings) return { status: 404, body: null };
      const vmHelper = findApprovedOperatorHelper(vmSettings, helperKid);
      identity = vmHelper ? { state: 'approved', publicKey: vmHelper.publicKey } : null;
    } else {
      if (!this.isPublicEnabled() || request.recipient !== OPERATOR_HOME_RECIPIENT) {
        return { status: 404, body: null };
      }
      identity = op === 'enroll' ? null : this.getHelperIdentity(helperKid);
    }
    if (op !== 'enroll' && (!identity || (op === 'call' && !allowsOperatorCall(identity)))) {
      return { status: 404, body: OPERATOR_UNKNOWN_HELPER };
    }

    const receiver = this.keypair.getCached();
    if (!receiver) return { status: 404, body: null };
    let helperPublicKey: Uint8Array | null;
    let crypto: CryptoEnvelopeService;
    let plaintext: unknown;
    try {
      helperPublicKey =
        request.op === 'enroll'
          ? readOperatorEnrollPublicKey(request)
          : identity && base64UrlToBytes(identity.publicKey);
      if (!helperPublicKey) return { status: 400, body: null };
      crypto = createOperatorEnvelopeService(receiver, helperPublicKey, helperKid, randomBytes);
      plaintext = await crypto.open(request.envelope, operatorRequestContext(instanceId, request));
    } catch {
      return { status: 400, body: null };
    }

    const seal = async (
      result: EnrollmentResult | OperatorSealedRefusal | CallResponse,
      homeField?: { dirVersion: number } | { directory: OperatorVmDirectory },
    ): Promise<SealedReply> => {
      const answer = {
        ...result,
        serverTime: 'serverTime' in result ? result.serverTime : Date.now(),
        ...homeField,
      };
      return {
        status: 200,
        body: await crypto.seal(answer, operatorAnswerContext(instanceId, request)),
      };
    };
    if (request.op === 'enroll') {
      const parsed = enrollSchema.safeParse(plaintext);
      if (!parsed.success) return { status: 400, body: null };
      const input = parsed.data;
      const offer = this.readOffer(input.offerId, instanceId);
      if (!offer) return seal({ code: 'OFFER_EXPIRED' });
      const transcript = buildOperatorEnrollTranscript({
        homePublicKey: receiver.publicKey,
        helperPublicKey,
        instanceId,
        offerId: input.offerId,
      });
      if (!verifyPairingMac(offer.secret, transcript, base64UrlToBytes(input.mac))) {
        return { status: 403, body: null };
      }
      const admission = await this.checkReplay(request.rid, input.ts);
      if (!admission.ok) return seal(admission.refusal);
      const directory = await this.publicLink.readVmDirectory();
      if (!this.isPublicEnabled()) return { status: 404, body: null };
      const enrollment = this.enroll({
        offerId: input.offerId,
        instanceId,
        kid: helperKid,
        publicKey: request.helperPublicKey,
        label: input.label,
        clientIp: clientIp && isIP(clientIp) ? clientIp : null,
        safetyCode: deriveSafetyNumber(receiver.publicKey, helperPublicKey),
      });
      return seal(enrollment, 'state' in enrollment ? { directory } : undefined);
    }

    const call = op === 'call' ? callSchema.safeParse(plaintext) : null;
    const parsed = call ?? statusSchema.safeParse(plaintext);
    if (!parsed.success) return { status: 400, body: null };
    const admission = await this.checkReplay(request.rid, parsed.data.ts);
    const versionField =
      call?.success && !fallback
        ? { dirVersion: (await this.publicLink.readVmDirectory()).dirVersion }
        : undefined;
    if (!admission.ok) return seal(admission.refusal, versionField);
    if (call?.success && waits() && !allowsPendingMessage(call.data.body)) {
      return seal({ code: 'HELPER_PENDING_APPROVAL', serverTime: Date.now() }, versionField);
    }
    if (call?.success) {
      if (fallback) {
        const current = this.getVmCallSettings(request, fallback.version);
        if (!current) return { status: 404, body: null };
        const approved = findApprovedOperatorHelper(current, helperKid);
        if (!approved || approved.publicKey !== identity?.publicKey) {
          return { status: 404, body: OPERATOR_UNKNOWN_HELPER };
        }
        const { remoteId, confirmDestructive } = current;
        return seal(
          await this.dispatchCall(
            {
              kind: 'helper',
              kid: helperKid,
              fallback: {
                remoteId,
                confirmDestructive,
                codeReadingEnabled: codeReadingFromWire(current),
                peers: fallback.peers,
              },
            },
            call.data,
          ),
        );
      }
      if (!this.isPublicEnabled()) return { status: 404, body: null };
      const current = this.getHelperIdentity(helperKid);
      if (!current || !allowsOperatorCall(current))
        return { status: 404, body: OPERATOR_UNKNOWN_HELPER };
      if (current.state === 'pending' && !allowsPendingMessage(call.data.body)) {
        return seal({ code: 'HELPER_PENDING_APPROVAL', serverTime: Date.now() }, versionField);
      }

      const isAdmitted = () =>
        this.isPublicEnabled() &&
        this.getHelperIdentity(helperKid)?.state === 'approved' &&
        !waits();
      const result = await this.dispatchCall(
        { kind: 'helper', kid: helperKid, held, isAdmitted },
        call.data,
      );
      // A write already ran, so its caller must get the answer.
      if (isOperatorRead(call.data.body) && !isAdmitted()) {
        if (!this.isPublicEnabled()) return { status: 404, body: null };
        const after = this.getHelperIdentity(helperKid);
        if (!after || !allowsOperatorCall(after) || !allowsPendingMessage(call.data.body))
          return { status: 404, body: OPERATOR_UNKNOWN_HELPER };
      }
      if (current.state === 'approved') {
        await this.recordLastSeen(helperKid).catch(() => {
          logger.warn('Failed to record operator helper activity');
        });
      }
      return seal(result, versionField);
    }

    await this.recordLastSeen(helperKid);
    const directory = await this.publicLink.readVmDirectory();
    if (!this.isPublicEnabled()) return { status: 404, body: null };
    const current = this.getHelperIdentity(helperKid);
    if (!current) return { status: 404, body: OPERATOR_UNKNOWN_HELPER };
    return seal(this.stateAnswer(current), { directory });
  }

  private getVmCallSettings(request: OperatorSealedRequest, version: string) {
    if (request.op !== 'call') return;
    const settings = this.settings.getHostOperatorPublicSettings()?.settings;
    if (
      settings?.publicEnabled &&
      settings.version === version &&
      settings.remoteId === request.recipient
    ) {
      return settings;
    }
  }

  private async dispatchCall(
    caller: OperatorCaller,
    call: OperatorCallPlaintext,
  ): Promise<CallResponse> {
    let request: Request;
    try {
      request = buildForwardedOperatorRequest(call.headers, JSON.stringify(call.body));
    } catch {
      return { status: 400, headers: {}, body: null };
    }

    try {
      const response = await this.handler.handle(request, call.body, caller);
      return {
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: response.body ? await response.text() : null,
      };
    } catch {
      logger.warn('Failed to dispatch sealed Operator MCP request');
      return { status: 500, headers: {}, body: null };
    }
  }

  private isPublicEnabled(): boolean {
    return this.settings.getOperatorMcpSettings().publicEnabled;
  }

  private requireOfferEndpoint() {
    if (!this.isPublicEnabled())
      throw new ConflictException('Turn on Public access to add a helper.');
    const endpoint = this.tunnel.getSealedHomeEndpoint();
    if (!endpoint)
      throw new ConflictException('Connect to a bridge that supports sealed operator calls.');
    return endpoint;
  }

  private enroll({
    offerId,
    instanceId,
    ...detail
  }: Omit<PendingOperatorHelper, 'pendingId' | 'createdAt' | 'expiresAt'> & {
    offerId: string;
    instanceId: string;
  }): EnrollmentResult {
    const offer = this.readOffer(offerId, instanceId);
    if (!offer) return { code: 'OFFER_EXPIRED' };
    if (offer.kid && offer.kid !== detail.kid) return { code: 'OFFER_USED' };

    const existing = this.getHelperIdentity(detail.kid);
    if (offer.kid || (existing && allowsOperatorCall(existing))) {
      offer.kid = detail.kid;
      return existing
        ? { ...this.stateAnswer(existing), safetyCode: detail.safetyCode }
        : { code: 'OFFER_EXPIRED' };
    }

    // Bind the offer and record the request together after authentication and durable replay admission.
    const createdAt = Date.now();
    const request = {
      ...detail,
      pendingId: randomUUID(),
      createdAt,
      expiresAt: createdAt + PENDING_TTL_MS,
    };
    offer.kid = detail.kid;
    this.pending.set(detail.kid, { request, claimed: false, denied: false });
    this.events.publishHint('operator.helper.pending', request);
    return { state: 'pending', safetyCode: request.safetyCode };
  }

  private stateAnswer({ state, safetyCode }: HelperState): HelperState {
    return { state, ...(safetyCode === undefined ? {} : { safetyCode }) };
  }

  private readOffer(offerId: string, instanceId: string): Offer | null {
    const offer = this.offers.get(offerId);
    if (!offer || offer.instanceId !== instanceId) return null;
    if (Date.now() < offer.expiresAt) return offer;
    this.dropOffer(offerId, offer);
    return null;
  }

  private dropOffer(offerId: string, offer: Offer): void {
    clearTimeout(offer.timer);
    offer.secret.fill(0);
    this.offers.delete(offerId);
  }

  private prunePending(now: number): void {
    for (const [kid, entry] of this.pending) {
      // Retain an expired key for status while a helper can still be waiting for approval.
      const keepUntil = entry.request.expiresAt + (entry.denied ? 0 : PENDING_TTL_MS);
      if (!entry.claimed && keepUntil <= now) this.pending.delete(kid);
    }
  }
}
