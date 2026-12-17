import { describe, expect, it } from 'vitest';
import {
  base64UrlToBytes,
  buildOperatorEnrollTranscript,
  bytesToBase64Url,
  computePairingMac,
  CryptoEnvelopeService,
  deriveOperatorSharedKey,
  deriveSharedKey,
  E2eeAuthenticationError,
  encodeOperatorHelperOffer,
  fromX25519PrivateKey,
  generateOperatorRequestId,
  operatorAnswerContext,
  operatorRequestContext,
  parseOperatorHelperOffer,
  readOperatorEnrollPublicKey,
  verifyPairingMac,
} from '../index';
import type { E2eeContext, OperatorHelperOffer, OperatorSealedEnrollRequest } from '../index';

const home = fromX25519PrivateKey(new Uint8Array(32).fill(1));
const helper = fromX25519PrivateKey(new Uint8Array(32).fill(2));
const other = fromX25519PrivateKey(new Uint8Array(32).fill(3));
const instanceId = 'c2dc1829-a28d-4881-a44c-3a8cf8cbfbb4';
const anotherInstanceId = 'b17a2f5f-6243-4f16-8a47-2d46bd642a31';
const rid = generateOperatorRequestId((length) => new Uint8Array(length).fill(4));
const anotherRid = generateOperatorRequestId((length) => new Uint8Array(length).fill(5));
const request = { op: 'call', recipient: 'home', rid } as const;
const secret = new Uint8Array(32).fill(6);
const transcript = {
  homePublicKey: home.publicKey,
  helperPublicKey: helper.publicKey,
  instanceId,
  offerId: 'offer-1',
};

function envelopeServices() {
  let nextNonce = 0;
  const randomBytes = (length: number) => new Uint8Array(length).fill(nextNonce++);
  const create = (local: typeof home, peer: typeof home) => {
    const key = deriveOperatorSharedKey(local.privateKey, peer.publicKey);
    return new CryptoEnvelopeService(
      {
        resolveSealKey: () => ({ kid: local.kid, key }),
        getKeyById: (kid) => (kid === peer.kid ? key : undefined),
      },
      randomBytes,
    );
  };
  return { helperCrypto: create(helper, home), homeCrypto: create(home, helper) };
}

// The shared boundary can test the actual AEAD, transcript and parser without a relay.
describe('operator E2EE', () => {
  it.each([
    {
      op: 'enroll',
      plaintext: { ts: 100, offerId: 'offer-1', mac: 'mac', label: 'a helper' },
      answer: { state: 'pending', safetyCode: 'a safety code', serverTime: 101 },
    },
    {
      op: 'status',
      plaintext: { ts: 100 },
      answer: { state: 'approved', serverTime: 101 },
    },
    {
      op: 'call',
      plaintext: {
        ts: 100,
        headers: { 'mcp-protocol-version': '2025-03-26' },
        body: { jsonrpc: '2.0', method: 'tools/list', id: 1 },
      },
      answer: { status: 200, headers: {}, body: '{}', serverTime: 101 },
    },
  ] as const)('seals and opens a $op request and answer', async ({ op, plaintext, answer }) => {
    const { helperCrypto, homeCrypto } = envelopeServices();
    const route = { ...request, op };
    const requestContext = operatorRequestContext(instanceId, route);
    const answerContext = operatorAnswerContext(instanceId, route);
    expect(
      await homeCrypto.open(await helperCrypto.seal(plaintext, requestContext), requestContext),
    ).toEqual(plaintext);
    expect(
      await helperCrypto.open(await homeCrypto.seal(answer, answerContext), answerContext),
    ).toEqual(answer);
  });

  it.each<[string, E2eeContext]>([
    ['operation', operatorRequestContext(instanceId, { ...request, op: 'status' })],
    ['recipient', operatorRequestContext(instanceId, { ...request, recipient: 'remote-1' })],
    ['request ID', operatorRequestContext(instanceId, { ...request, rid: anotherRid })],
    ['instance ID', operatorRequestContext(anotherInstanceId, request)],
    [
      'direction',
      { ...operatorRequestContext(instanceId, request), direction: 'instance-to-helper' },
    ],
  ])('authenticates the request %s', async (_name, editedContext) => {
    const { helperCrypto, homeCrypto } = envelopeServices();
    const envelope = await helperCrypto.seal(
      { ts: 100 },
      operatorRequestContext(instanceId, request),
    );
    await expect(homeCrypto.open(envelope, editedContext)).rejects.toBeInstanceOf(
      E2eeAuthenticationError,
    );
  });

  it.each<[string, E2eeContext]>([
    ['operation', operatorAnswerContext(instanceId, { ...request, op: 'status' })],
    ['request ID', operatorAnswerContext(instanceId, { ...request, rid: anotherRid })],
    ['instance ID', operatorAnswerContext(anotherInstanceId, request)],
    [
      'direction',
      { ...operatorAnswerContext(instanceId, request), direction: 'helper-to-instance' },
    ],
  ])('authenticates the answer %s', async (_name, editedContext) => {
    const { helperCrypto, homeCrypto } = envelopeServices();
    const envelope = await homeCrypto.seal(
      { state: 'approved', serverTime: 101 },
      operatorAnswerContext(instanceId, request),
    );
    await expect(helperCrypto.open(envelope, editedContext)).rejects.toBeInstanceOf(
      E2eeAuthenticationError,
    );
  });

  it('derives distinct operator and mobile keys for the same key pair', () => {
    expect(deriveOperatorSharedKey(home.privateKey, helper.publicKey)).not.toEqual(
      deriveSharedKey(home.privateKey, helper.publicKey),
    );
  });

  it('rejects enrollment when the public key does not match the helper ID', () => {
    const enroll: OperatorSealedEnrollRequest = {
      ...request,
      v: 1,
      op: 'enroll',
      helperKid: helper.kid,
      helperPublicKey: bytesToBase64Url(helper.publicKey),
      envelope: {},
    };
    expect(readOperatorEnrollPublicKey(enroll)).toEqual(helper.publicKey);
    expect(readOperatorEnrollPublicKey({ ...enroll, helperKid: other.kid })).toBeNull();
  });

  it('requires 128 random bits encoded as an unpadded request ID', () => {
    expect(base64UrlToBytes(rid)).toEqual(new Uint8Array(16).fill(4));
    expect(() => generateOperatorRequestId(() => new Uint8Array(15))).toThrow(/16 bytes/);
  });
});

describe('operator enrollment MAC', () => {
  const mac = computePairingMac(secret, buildOperatorEnrollTranscript(transcript));

  it('verifies with the same transcript and secret', () => {
    expect(verifyPairingMac(secret, buildOperatorEnrollTranscript(transcript), mac)).toBe(true);
    expect(
      verifyPairingMac(new Uint8Array(32), buildOperatorEnrollTranscript(transcript), mac),
    ).toBe(false);
  });

  it.each([
    { homePublicKey: other.publicKey },
    { helperPublicKey: other.publicKey },
    { instanceId: anotherInstanceId },
    { offerId: 'offer-2' },
  ])('rejects a changed transcript field %o', (change) => {
    expect(
      verifyPairingMac(secret, buildOperatorEnrollTranscript({ ...transcript, ...change }), mac),
    ).toBe(false);
  });
});

describe('operator helper offer', () => {
  const offer: OperatorHelperOffer = {
    v: 1,
    bridgeUrl: 'https://api.devchain.cc',
    instanceId,
    homePublicKey: bytesToBase64Url(home.publicKey),
    offerId: transcript.offerId,
    secret: bytesToBase64Url(secret),
  };

  it('round-trips an offer as unpadded base64url JSON', () => {
    const encoded = encodeOperatorHelperOffer(offer);
    expect(encoded).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(parseOperatorHelperOffer(encoded)).toEqual(offer);
  });

  it.each([
    { v: 2 },
    { homePublicKey: bytesToBase64Url(new Uint8Array(31)) },
    { secret: bytesToBase64Url(new Uint8Array(33)) },
    { secret: 'A'.repeat(42) + 'B' },
    { instanceId: 'invalid' },
    { bridgeUrl: 'file:///tmp/bridge' },
    { bridgeUrl: 'https://user:password@api.devchain.cc' },
    { offerId: '' },
  ])('rejects malformed or unsupported offer fields %o', (change) => {
    const encoded = bytesToBase64Url(
      new TextEncoder().encode(JSON.stringify({ ...offer, ...change })),
    );
    expect(parseOperatorHelperOffer(encoded)).toBeNull();
  });

  it.each(['', 'invalid=', 'xxxx'])('rejects a malformed setup line %s', (encoded) => {
    expect(parseOperatorHelperOffer(encoded)).toBeNull();
  });
});
