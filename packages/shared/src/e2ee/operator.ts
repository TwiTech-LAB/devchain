import { z } from 'zod';
import {
  isOperatorHelperKid,
  isOperatorLinkInstanceId,
  isOperatorRecipient,
  isOperatorRecord,
  OPERATOR_HOME_RECIPIENT,
  OPERATOR_RID_BYTES,
} from '../tunnel-protocol.js';
import type { OperatorSealedEnrollRequest, OperatorSealedRequest } from '../tunnel-protocol.js';
import { base64UrlToBytes, bytesToBase64Url, isBase64UrlBytes } from './base64.js';
import { CryptoEnvelopeService } from './crypto-envelope.service.js';
import type { E2eeContext, RandomBytes } from './envelope.js';
import { deriveOperatorSharedKey, PAIRING_SECRET_BYTES } from './key-exchange.js';
import { deriveKid, X25519_PUBLIC_KEY_BYTES, type E2eeKeyPair } from './keypair.js';

export const OPERATOR_HELPER_NAME = 'devchain-operator-helper';
export const OPERATOR_HELPER_PROFILE_DIRNAME = '.devchain-helper';
export const OPERATOR_HELPER_OFFER_VERSION = 1;

type OperatorRequestRoute = Pick<OperatorSealedRequest, 'op' | 'recipient' | 'rid'>;
type OperatorAnswerRoute = Pick<OperatorSealedRequest, 'op' | 'rid'>;

export function operatorRequestContext(
  recipientInstanceId: string,
  route: OperatorRequestRoute,
): E2eeContext {
  return {
    lane: 'operator',
    direction: 'helper-to-instance',
    instanceId: recipientInstanceId,
    routeKey: `${route.op}|${route.recipient}|${route.rid}`,
  };
}

export function operatorAnswerContext(
  responderInstanceId: string,
  route: OperatorAnswerRoute,
): E2eeContext {
  return {
    lane: 'operator',
    direction: 'instance-to-helper',
    instanceId: responderInstanceId,
    routeKey: `${route.op}|${route.rid}`,
  };
}

export function generateOperatorRequestId(randomBytes: RandomBytes): string {
  const bytes = randomBytes(OPERATOR_RID_BYTES);
  if (bytes.length !== OPERATOR_RID_BYTES) {
    throw new Error(`Operator request ID RNG must return ${OPERATOR_RID_BYTES} bytes`);
  }
  return bytesToBase64Url(bytes);
}

/** Seal under the own key ID and open only envelopes sealed under the peer key ID. */
export function createOperatorEnvelopeService(
  own: Pick<E2eeKeyPair, 'kid' | 'privateKey'>,
  peerPublicKey: Uint8Array,
  peerKid: string,
  randomBytes: RandomBytes,
): CryptoEnvelopeService {
  const key = deriveOperatorSharedKey(own.privateKey, peerPublicKey);
  return new CryptoEnvelopeService(
    {
      resolveSealKey: () => ({ kid: own.kid, key }),
      getKeyById: (kid) => (kid === peerKid ? key : undefined),
    },
    randomBytes,
  );
}

/** Use the enrollment key only when it matches the claimed helper ID. */
export function readOperatorEnrollPublicKey(
  request: OperatorSealedEnrollRequest,
): Uint8Array | null {
  const publicKey = base64UrlToBytes(request.helperPublicKey);
  return deriveKid(publicKey) === request.helperKid ? publicKey : null;
}

interface OperatorTimestampedRequest {
  /** Unix time in milliseconds. */
  ts: number;
}

export interface OperatorEnrollPlaintext extends OperatorTimestampedRequest {
  offerId: string;
  /** Unpadded base64url of the HMAC-SHA256 tag. */
  mac: string;
  label: string;
}

export interface OperatorCallPlaintext extends OperatorTimestampedRequest {
  headers: Record<string, string>;
  body: unknown;
}

interface OperatorTimedAnswer {
  /** Receiver time in Unix milliseconds. */
  serverTime: number;
}

export interface OperatorCallAnswer extends OperatorTimedAnswer {
  status: number;
  headers: Record<string, string>;
  body: string | null;
  /** Present on directory-aware home receivers. VM receivers omit it. */
  dirVersion?: number;
}

export interface OperatorVmDirectory {
  dirVersion: number;
  vms: Array<{
    remoteId: string;
    name: string;
    instanceId: string;
    publicKey: string;
    kid: string;
  }>;
}

/** A key ID with the unpadded base64url X25519 public key that it derives from. */
export function isOperatorKeyIdentity(
  value: unknown,
): value is Record<string, unknown> & { kid: string; publicKey: string } {
  return (
    isOperatorRecord(value) &&
    typeof value.publicKey === 'string' &&
    isBase64UrlBytes(value.publicKey, X25519_PUBLIC_KEY_BYTES) &&
    isOperatorHelperKid(value.kid) &&
    value.kid === deriveKid(base64UrlToBytes(value.publicKey))
  );
}

export function isOperatorVmDirectory(value: unknown): value is OperatorVmDirectory {
  if (
    !isOperatorRecord(value) ||
    typeof value.dirVersion !== 'number' ||
    !Number.isSafeInteger(value.dirVersion) ||
    value.dirVersion < 0 ||
    !Array.isArray(value.vms)
  ) {
    return false;
  }
  const ids = new Set<string>();
  for (const vm of value.vms) {
    if (
      !isOperatorRecord(vm) ||
      !isOperatorRecipient(vm.remoteId) ||
      vm.remoteId === OPERATOR_HOME_RECIPIENT ||
      ids.has(vm.remoteId) ||
      typeof vm.name !== 'string' ||
      !isOperatorLinkInstanceId(vm.instanceId) ||
      !isOperatorKeyIdentity(vm)
    ) {
      return false;
    }
    ids.add(vm.remoteId);
  }
  return true;
}

export const OPERATOR_HELPER_STATES = [
  'pending',
  'approved',
  'denied',
  'expired',
  'revoked',
] as const;

export interface OperatorHelperStateAnswer extends OperatorTimedAnswer {
  state: (typeof OPERATOR_HELPER_STATES)[number];
  safetyCode?: string;
  /** Present on directory-aware home receivers. */
  directory?: OperatorVmDirectory;
}

export type OperatorTimestampRefusal = OperatorTimedAnswer &
  ({ code: 'CLOCK_SKEW' } | { code: 'RESTARTED'; notBefore: number });

export type OperatorReplayRefusal =
  | OperatorTimestampRefusal
  | (OperatorTimedAnswer & { code: 'REPLAY_REFUSED' | 'CAPACITY' });

export type OperatorSealedRefusal =
  | OperatorReplayRefusal
  | (OperatorTimedAnswer & { code: 'HELPER_PENDING_APPROVAL' | 'OFFER_USED' | 'OFFER_EXPIRED' });

/**
 * Return an HTTP(S) URL without trailing slashes, or null when the value does not parse or has
 * credentials, a query, or a fragment.
 */
export function normalizeHttpBaseUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return null;
  }
  return url.href.replace(/\/+$/, '');
}

function isBridgeUrl(value: string): boolean {
  return /^https?:\/\//.test(value) && !/\s/.test(value) && normalizeHttpBaseUrl(value) !== null;
}

const operatorHelperOfferSchema = z
  .object({
    v: z.literal(OPERATOR_HELPER_OFFER_VERSION),
    bridgeUrl: z.string().refine(isBridgeUrl),
    instanceId: z.string().refine(isOperatorLinkInstanceId),
    homePublicKey: z.string().refine((value) => isBase64UrlBytes(value, X25519_PUBLIC_KEY_BYTES)),
    offerId: z.string().min(1),
    secret: z.string().refine((value) => isBase64UrlBytes(value, PAIRING_SECRET_BYTES)),
  })
  .strict();

/** Public key and secret fields use unpadded base64url. */
export type OperatorHelperOffer = z.infer<typeof operatorHelperOfferSchema>;

export function encodeOperatorHelperOffer(offer: OperatorHelperOffer): string {
  const validated = operatorHelperOfferSchema.safeParse(offer);
  if (!validated.success) throw new TypeError('Invalid operator helper offer');
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(validated.data)));
}

export function parseOperatorHelperOffer(encoded: string): OperatorHelperOffer | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(base64UrlToBytes(encoded)));
  } catch {
    return null;
  }
  const validated = operatorHelperOfferSchema.safeParse(value);
  return validated.success ? validated.data : null;
}
