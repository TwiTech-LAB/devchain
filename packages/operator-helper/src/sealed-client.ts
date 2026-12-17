import {
  base64UrlToBytes,
  buildOperatorEnrollTranscript,
  bytesToBase64Url,
  computeOperatorRetryTimestamp,
  computePairingMac,
  createOperatorEnvelopeService,
  deriveKid,
  deriveSafetyNumber,
  generateOperatorRequestId,
  isE2eeEnvelope,
  isOperatorHeaderRecord,
  isOperatorHomeOfflineAnswer,
  isOperatorHomeOnlineAnswer,
  isOperatorRecord,
  isOperatorVmDirectory,
  isRepeatSafeOperatorMessage,
  operatorAnswerContext,
  operatorRequestContext,
  operatorSealedPath,
  operatorTargetRequiredRefusal,
  OPERATOR_DISCOVERY_METHODS,
  OPERATOR_HELPER_STATES,
  OPERATOR_HOME_RECIPIENT,
  OPERATOR_LINK_NOT_FOUND,
  OPERATOR_RELAY_TIMEOUT_MS,
  OPERATOR_SEALED_VERSION,
  OPERATOR_UNKNOWN_HELPER,
  type CryptoEnvelopeService,
  type OperatorCallAnswer,
  type OperatorCallPlaintext,
  type OperatorEnrollPlaintext,
  type OperatorHelperStateAnswer,
  type OperatorHomeOfflineAnswer,
  type OperatorHomeOnlineAnswer,
  type OperatorSealedRequest,
  type OperatorTimestampRefusal,
} from '@devchain/shared';
import { randomBytes } from 'node:crypto';
import {
  isModernProtocolVersion,
  isNonNegativeSafeInteger,
  OlderVmDirectoryError,
  readVmDirectory,
  saveVmDirectory,
  type HelperProfile,
} from './profile.js';
import { selectVm } from './vm-routing.js';

type CallOperation = { op: 'call'; plaintext: Omit<OperatorCallPlaintext, 'ts'> };
type Operation =
  | { op: 'enroll'; plaintext: Omit<OperatorEnrollPlaintext, 'ts'> }
  | { op: 'status'; plaintext: Record<string, never> }
  | CallOperation;

type Receiver = { instanceId: string; recipient: string; crypto: CryptoEnvelopeService };
type VmReceiver = Receiver & { candidateCount: number };
type AuthenticatedAnswer = Record<string, unknown> & { serverTime: number };
type ReceivedAnswer = { answer: AuthenticatedAnswer; receiver: Receiver };
type Reply =
  | { answer: AuthenticatedAnswer }
  | OperatorHomeOfflineAnswer
  | OperatorHomeOnlineAnswer;

const UNKNOWN_OUTCOME_MESSAGE = 'Outcome unknown. Read the state before you repeat the call.';
const DISCOVERY_TIMEOUT_MS = 5_000;
const HOME_PROBE_INTERVAL_MS = 30_000;
const RELAY_TIMEOUT = 'Relay request timed out.';
const RELAY_UNREACHABLE = 'Cannot reach the relay. Check network, proxy and TLS settings.';
/** The bridge's request body limit (its Fastify default), which applies to the sealed frame. */
export const SEALED_FRAME_LIMIT_BYTES = 1_048_576;

export interface SealedClientOptions {
  /** Refuse locally, before sending, a sealed frame larger than this many bytes. */
  frameLimitBytes?: number;
}

/** The sealed frame exceeds the configured limit. Nothing was sent. */
export class SealedRequestTooLargeError extends Error {
  constructor() {
    super('The MCP request is too large for DevChain.');
  }
}

class ReceiverUnavailableError extends Error {}

export class HomeUnavailableError extends ReceiverUnavailableError {
  constructor(message = 'Home is offline.') {
    super(message);
  }
}

class VmRouteUnavailableError extends ReceiverUnavailableError {
  constructor() {
    super('DevChain refused the request (HTTP 404).');
  }
}

class OperatorRoutingError extends Error {
  constructor(
    readonly status: number,
    readonly code: 'TARGET_REQUIRED' | 'HOME_OFFLINE_RETRY',
    message: string,
    readonly details: unknown = null,
  ) {
    super(message);
  }
}

function timestampRefusal(answer: Record<string, unknown>): OperatorTimestampRefusal | null {
  const { code, serverTime, notBefore } = answer;
  if (!isNonNegativeSafeInteger(serverTime)) return null;
  if (code === 'CLOCK_SKEW') return { code, serverTime };
  if (code === 'RESTARTED' && isNonNegativeSafeInteger(notBefore)) {
    return { code, serverTime, notBefore };
  }
  return null;
}

function refusalError(reason: string): Error {
  return new Error(
    `DevChain refused this attempt (${reason}). The call may have run before. Read the state, then retry.`,
  );
}

function isDiscovery(operation: Operation): boolean {
  if (operation.op !== 'call' || !isOperatorRecord(operation.plaintext.body)) return false;
  const { id, method } = operation.plaintext.body;
  return (
    id === undefined ||
    (method === 'ping' && isRepeatSafeOperatorMessage(operation.plaintext.body)) ||
    (typeof method === 'string' && OPERATOR_DISCOVERY_METHODS.includes(method))
  );
}

export class SealedClient {
  readonly safetyCode: string;
  private readonly home: Receiver;
  private readonly endpoint: string;
  private readonly offsets = new Map<string, number>();
  private offline: { eligible: string[]; until: number; discoveryError?: string } | null = null;

  constructor(
    private readonly profile: HelperProfile,
    private readonly options: SealedClientOptions = {},
  ) {
    const { instanceId, bridgeUrl, homePublicKey, keypair } = profile;
    this.home = {
      instanceId,
      recipient: OPERATOR_HOME_RECIPIENT,
      crypto: createOperatorEnvelopeService(
        keypair,
        homePublicKey,
        deriveKid(homePublicKey),
        randomBytes,
      ),
    };
    this.safetyCode = deriveSafetyNumber(homePublicKey, keypair.publicKey);
    this.endpoint = bridgeUrl + operatorSealedPath(instanceId);
  }

  enroll(
    offerId: string,
    secret: Uint8Array,
    label: string,
  ): Promise<OperatorHelperStateAnswer> {
    const { instanceId, homePublicKey, keypair } = this.profile;
    const transcript = buildOperatorEnrollTranscript({
      homePublicKey,
      helperPublicKey: keypair.publicKey,
      instanceId,
      offerId,
    });
    const mac = bytesToBase64Url(computePairingMac(secret, transcript));
    return this.state({ op: 'enroll', plaintext: { offerId, mac, label } });
  }

  status(): Promise<OperatorHelperStateAnswer> {
    return this.state({ op: 'status', plaintext: {} });
  }

  async call(
    body: unknown,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<OperatorCallAnswer> {
    const operation = { op: 'call', plaintext: { headers, body } } as const;
    const deadline = isDiscovery(operation)
      ? AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)
      : undefined;
    let response: ReceivedAnswer;
    try {
      response = await this.request(operation, signal, deadline);
    } catch (error) {
      if (
        !(error instanceof OperatorRoutingError) ||
        !isOperatorRecord(body) ||
        body.id === undefined
      ) {
        throw error;
      }
      const { status, code, message, details } = error;
      const data = { status, code, message, details };
      const version = headers['mcp-protocol-version'];
      const outcome =
        body.method === 'tools/call'
          ? {
              result: {
                // Modern MCP revisions require the result discriminator.
                ...(version && isModernProtocolVersion(version)
                  ? { resultType: 'complete' }
                  : {}),
                isError: true,
                content: [{ type: 'text', text: JSON.stringify(data) }],
              },
            }
          : { error: { code: -32000, message, data } };
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: body.id, ...outcome }),
        serverTime: Date.now(),
      };
    }
    const {
      status,
      body: result,
      headers: responseHeaders,
      serverTime,
      dirVersion,
    } = response.answer;
    if (
      typeof status !== 'number' ||
      !Number.isInteger(status) ||
      status < 200 ||
      status > 599 ||
      (typeof result !== 'string' && result !== null) ||
      !isOperatorHeaderRecord(responseHeaders)
    ) {
      throw new Error('Invalid sealed call answer from DevChain.');
    }
    return {
      status,
      body: result,
      headers: responseHeaders,
      serverTime,
      ...(response.receiver === this.home && isNonNegativeSafeInteger(dirVersion)
        ? { dirVersion }
        : {}),
    };
  }

  private async state(
    operation: Exclude<Operation, { op: 'call' }>,
    signal?: AbortSignal,
    deadline?: AbortSignal,
    minimumVersion?: number,
  ): Promise<OperatorHelperStateAnswer> {
    const { answer } = await this.request(operation, signal, deadline);
    const { safetyCode, serverTime, directory } = answer;
    const state = OPERATOR_HELPER_STATES.find((known) => known === answer.state);
    if (state === undefined || (safetyCode !== undefined && safetyCode !== this.safetyCode)) {
      throw new Error('Invalid sealed enrollment state from DevChain.');
    }
    if (directory === undefined && minimumVersion === undefined) return { state, serverTime };
    if (!isOperatorVmDirectory(directory)) {
      throw new Error('Invalid sealed DevChain VM directory.');
    }
    if (minimumVersion !== undefined && directory.dirVersion < minimumVersion) {
      throw new OlderVmDirectoryError();
    }
    await saveVmDirectory(this.profile, directory);
    return { state, serverTime, directory };
  }

  private async refreshDirectory(
    version: unknown,
    signal?: AbortSignal,
    deadline?: AbortSignal,
  ) {
    if (!isNonNegativeSafeInteger(version)) {
      throw new Error('Invalid DevChain VM directory version.');
    }
    const current = await readVmDirectory(this.profile);
    if (current && version < current.dirVersion) throw new OlderVmDirectoryError();
    if (version === current?.dirVersion) return;
    try {
      await this.state(
        { op: 'status', plaintext: {} },
        signal,
        deadline ?? AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
        version,
      );
    } catch (error) {
      // An unavailable status probe does not erase the already authenticated call outcome.
      if (!(error instanceof HomeUnavailableError)) throw error;
    }
  }

  private async chooseVm(
    body: unknown,
    eligible: string[],
    tried?: ReadonlySet<string>,
  ): Promise<VmReceiver | undefined> {
    const directory = eligible.length ? await readVmDirectory(this.profile) : null;
    const route = selectVm(body, eligible, directory, tried);
    if (route.kind === 'target-required') {
      const { status, code, message, details } = operatorTargetRequiredRefusal(route.peers);
      throw new OperatorRoutingError(status, code, message, details);
    }
    if (route.kind === 'unavailable') return undefined;
    const { vm } = route;
    return {
      instanceId: vm.instanceId,
      recipient: vm.remoteId,
      candidateCount: route.candidateCount,
      crypto: createOperatorEnvelopeService(
        this.profile.keypair,
        base64UrlToBytes(vm.publicKey),
        vm.kid,
        randomBytes,
      ),
    };
  }

  private rememberOffline(eligible: string[], discoveryError?: string): void {
    this.offline = {
      eligible,
      until: performance.now() + HOME_PROBE_INTERVAL_MS,
      discoveryError,
    };
  }

  private async request(
    operation: Operation,
    signal?: AbortSignal,
    deadline?: AbortSignal,
  ): Promise<ReceivedAnswer> {
    const repeatSafe =
      operation.op !== 'call' || isRepeatSafeOperatorMessage(operation.plaintext.body);
    const { answer, receiver } =
      operation.op === 'call' && repeatSafe && deadline && isDiscovery(operation)
        ? await this.discover(operation, signal, deadline).catch((error: unknown) => {
            // One discovery wait per route window: later discovery answers from the cache.
            if (error instanceof HomeUnavailableError && this.offline) {
              this.offline.discoveryError = error.message;
            }
            throw error;
          })
        : await this.requestWithReroute(operation, repeatSafe, signal, deadline);

    if (operation.op === 'call' && receiver === this.home && answer.dirVersion !== undefined) {
      try {
        await this.refreshDirectory(answer.dirVersion, signal, deadline);
      } catch (error) {
        // Preserve the authenticated outcome of a non-repeatable call if its directory refresh fails.
        if (repeatSafe) throw error;
      }
    }
    switch (answer.code) {
      case 'CLOCK_SKEW':
      case 'RESTARTED':
      case 'REPLAY_REFUSED':
        throw refusalError(answer.code);
      case 'CAPACITY':
        throw new Error('DevChain is busy. Try again later.');
      case 'HELPER_PENDING_APPROVAL':
        throw new Error(`Waiting for approval in DevChain (code ${this.safetyCode}).`);
      case 'OFFER_EXPIRED':
        throw new Error('The DevChain setup offer expired. Create a new setup offer.');
      case 'OFFER_USED':
        throw new Error('The DevChain setup offer was already used. Create a new setup offer.');
      case undefined:
        return { answer, receiver };
      default:
        throw new Error('DevChain refused the sealed request.');
    }
  }

  private async discover(
    operation: CallOperation,
    signal: AbortSignal | undefined,
    deadline: AbortSignal,
  ): Promise<ReceivedAnswer> {
    const started = performance.now();
    const tried = new Set<string>();
    const { body } = operation.plaintext;
    const remembered = this.offline && started < this.offline.until ? this.offline : null;
    if (remembered?.discoveryError) throw new HomeUnavailableError(remembered.discoveryError);
    let eligible = remembered?.eligible;
    let vm = eligible ? await this.chooseVm(body, eligible, tried) : undefined;
    if (eligible && !vm) throw new HomeUnavailableError();

    for (;;) {
      signal?.throwIfAborted();
      if (deadline.aborted) throw new HomeUnavailableError(RELAY_TIMEOUT);
      const receiver = vm ?? this.home;
      tried.add(receiver.recipient);
      const candidates = vm
        ? vm.candidateCount + Number(!tried.has(OPERATOR_HOME_RECIPIENT))
        : 1;
      // Share the remaining deadline with the other known receivers and a possible Home probe.
      const remaining = DISCOVERY_TIMEOUT_MS - (performance.now() - started);
      const attemptDeadline =
        candidates > 1
          ? AbortSignal.any([
              deadline,
              AbortSignal.timeout(Math.max(1, Math.floor(remaining / candidates))),
            ])
          : deadline;

      let reply: Reply | undefined;
      try {
        const attemptAt = (ts: number) =>
          this.attempt(receiver, operation, ts, true, signal, attemptDeadline);
        const initial = await attemptAt(this.now(receiver));
        const refusal = 'answer' in initial ? timestampRefusal(initial.answer) : null;
        reply = refusal
          ? await attemptAt(computeOperatorRetryTimestamp(refusal, this.now(receiver)))
          : initial;
        if (refusal && 'answer' in reply) {
          const repeated = timestampRefusal(reply.answer);
          if (repeated) throw refusalError(repeated.code);
        }
      } catch (error) {
        if (!(error instanceof ReceiverUnavailableError)) throw error;
        if (
          error instanceof VmRouteUnavailableError &&
          this.offline?.eligible.includes(receiver.recipient)
        ) {
          this.offline = {
            ...this.offline,
            eligible: this.offline.eligible.filter((id) => id !== receiver.recipient),
          };
        } else if (receiver === this.home && !eligible) {
          this.rememberOffline([]);
          throw error;
        }
      }

      if (reply && 'answer' in reply) {
        if (deadline.aborted) throw new HomeUnavailableError(RELAY_TIMEOUT);
        return { answer: reply.answer, receiver };
      }
      if (reply?.route === 'home-offline') {
        eligible = reply.eligible;
        this.rememberOffline(eligible);
      } else if (reply?.route === 'home-online') {
        eligible = undefined;
        this.offline = null;
      }
      if (deadline.aborted) throw new HomeUnavailableError(RELAY_TIMEOUT);
      vm = eligible ? await this.chooseVm(body, eligible, tried) : undefined;
      if (!vm && tried.has(OPERATOR_HOME_RECIPIENT)) throw new HomeUnavailableError();
    }
  }

  private async requestWithReroute(
    operation: Operation,
    repeatSafe: boolean,
    signal?: AbortSignal,
    deadline?: AbortSignal,
  ): Promise<ReceivedAnswer> {
    const discovery = isDiscovery(operation);
    let receiver = this.home;
    if (operation.op === 'call' && this.offline && performance.now() < this.offline.until) {
      const vm = await this.chooseVm(operation.plaintext.body, this.offline.eligible);
      if (vm) receiver = vm;
      else if (discovery) throw new HomeUnavailableError(this.offline?.discoveryError);
    }

    let rerouted = false;
    let adjustedTime: number | undefined;
    let retriedTime = false;
    for (;;) {
      let reply: Reply;
      try {
        reply = await this.attempt(
          receiver,
          operation,
          adjustedTime ?? this.now(receiver),
          repeatSafe,
          signal,
          deadline,
        );
      } catch (error) {
        if (
          error instanceof VmRouteUnavailableError &&
          this.offline?.eligible.includes(receiver.recipient)
        ) {
          this.offline = null;
        }
        if (receiver === this.home && discovery && error instanceof HomeUnavailableError) {
          this.rememberOffline([], error.message);
        }
        throw error;
      }

      if ('route' in reply) {
        const eligible = reply.route === 'home-offline' ? reply.eligible : undefined;
        if (eligible) this.rememberOffline(eligible);
        else this.offline = null;
        if (operation.op !== 'call') throw new HomeUnavailableError();
        if (!repeatSafe) {
          throw new OperatorRoutingError(
            503,
            'HOME_OFFLINE_RETRY',
            'Home went offline. Read the state, then retry.',
          );
        }
        const next = eligible
          ? await this.chooseVm(operation.plaintext.body, eligible)
          : this.home;
        if (!next) throw new HomeUnavailableError();
        if (rerouted) throw new Error('DevChain changed routes again. Retry the request.');
        receiver = next;
        adjustedTime = undefined;
        // Each receiver visit gets its own single timestamp correction.
        retriedTime = false;
        rerouted = true;
        continue;
      }

      const refusal = timestampRefusal(reply.answer);
      if (!refusal || retriedTime) return { answer: reply.answer, receiver };
      if (!repeatSafe) throw refusalError(refusal.code);
      adjustedTime = computeOperatorRetryTimestamp(refusal, this.now(receiver));
      retriedTime = true;
    }
  }

  /** The current time on the receiver's clock, from the offset of its last authenticated answer. */
  private now(receiver: Receiver): number {
    return Date.now() + (this.offsets.get(receiver.instanceId) ?? 0);
  }

  private async attempt(
    receiver: Receiver,
    operation: Operation,
    ts: number,
    repeatSafe: boolean,
    signal?: AbortSignal,
    deadline?: AbortSignal,
  ): Promise<Reply> {
    const { instanceId, recipient, crypto } = receiver;
    const { keypair } = this.profile;
    const recoverDiscovery = repeatSafe && isDiscovery(operation);
    const route = {
      op: operation.op,
      recipient,
      rid: generateOperatorRequestId(randomBytes),
    };
    const fields = {
      recipient: route.recipient,
      rid: route.rid,
      v: OPERATOR_SEALED_VERSION,
      helperKid: keypair.kid,
      envelope: await crypto.seal(
        { ...operation.plaintext, ts },
        operatorRequestContext(instanceId, route),
      ),
    } satisfies Omit<OperatorSealedRequest, 'op'>;
    const frame: OperatorSealedRequest =
      operation.op === 'enroll'
        ? { ...fields, op: 'enroll', helperPublicKey: bytesToBase64Url(keypair.publicKey) }
        : { ...fields, op: operation.op };

    const payload = JSON.stringify(frame);
    const { frameLimitBytes } = this.options;
    if (frameLimitBytes !== undefined && Buffer.byteLength(payload) > frameLimitBytes) {
      throw new SealedRequestTooLargeError();
    }

    // Give the bridge time to return its own 504, which has different semantics from offline discovery.
    const timeout = deadline ?? AbortSignal.timeout(OPERATOR_RELAY_TIMEOUT_MS + 5_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    let bodyText: string | undefined;
    try {
      response = await fetch(this.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
        redirect: 'error',
        signal: requestSignal,
      });
      if (![429, 504, 502].includes(response.status)) bodyText = await response.text();
    } catch {
      signal?.throwIfAborted();
      if (!repeatSafe) throw new Error(UNKNOWN_OUTCOME_MESSAGE);
      throw this.receiverUnavailable(
        receiver,
        timeout.aborted ? RELAY_TIMEOUT : RELAY_UNREACHABLE,
      );
    }

    if (bodyText === undefined) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 429) throw new Error('DevChain is busy. Try again later.');
      // The tunnel can close after Home has received the request.
      if (
        (response.status === 502 && repeatSafe) ||
        (response.status === 504 && recoverDiscovery)
      ) {
        throw this.receiverUnavailable(receiver, `Relay returned HTTP ${response.status}.`);
      }
      throw new Error(
        operation.op === 'call' ? UNKNOWN_OUTCOME_MESSAGE : 'DevChain did not answer in time.',
      );
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyText);
    } catch {
      body = null;
    }
    signal?.throwIfAborted();
    const receivedAt = Date.now();
    if (response.status === 404 && isOperatorRecord(body)) {
      if (body.code === OPERATOR_UNKNOWN_HELPER.code) {
        throw new Error('Not approved on home. Run the setup again.');
      }
      if (
        receiver !== this.home &&
        body.statusCode === OPERATOR_LINK_NOT_FOUND.statusCode &&
        body.message === OPERATOR_LINK_NOT_FOUND.message
      ) {
        throw new VmRouteUnavailableError();
      }
    }
    if (
      recoverDiscovery &&
      (response.status === 400 || response.status === 404) &&
      !isE2eeEnvelope(body)
    ) {
      throw this.receiverUnavailable(receiver, `Relay returned HTTP ${response.status}.`);
    }
    if (!response.ok) {
      throw new Error(
        !repeatSafe && response.status >= 500
          ? UNKNOWN_OUTCOME_MESSAGE
          : `DevChain refused the request (HTTP ${response.status}).`,
      );
    }
    // The bridge answers a Home request with home-offline and a VM request with home-online.
    const isRouteAnswer: (
      value: unknown,
    ) => value is OperatorHomeOfflineAnswer | OperatorHomeOnlineAnswer =
      receiver === this.home ? isOperatorHomeOfflineAnswer : isOperatorHomeOnlineAnswer;
    if (isRouteAnswer(body) && body.rid === frame.rid) return body;

    let answer: unknown;
    try {
      if (!isE2eeEnvelope(body)) throw new Error('Expected a sealed answer');
      answer = await crypto.open(body, operatorAnswerContext(instanceId, route));
    } catch {
      throw new Error('Could not authenticate the sealed answer from DevChain.');
    }
    if (!isOperatorRecord(answer) || !isNonNegativeSafeInteger(answer.serverTime)) {
      throw new Error('Invalid sealed answer from DevChain.');
    }
    this.offsets.set(instanceId, answer.serverTime - receivedAt);
    if (receiver === this.home) this.offline = null;
    else if (this.offline) delete this.offline.discoveryError;
    return { answer: { ...answer, serverTime: answer.serverTime } };
  }

  private receiverUnavailable(receiver: Receiver, message: string): Error {
    return receiver === this.home
      ? new HomeUnavailableError(message)
      : new ReceiverUnavailableError('The selected VM is unavailable.');
  }
}
